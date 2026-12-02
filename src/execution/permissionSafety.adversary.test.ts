import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { posix } from 'node:path';
import { createAgent } from '../createAgent';
import { defineTool } from '../tools/defineTool';
import { defineRemoteSubagent } from '../subagents/remoteAgent';
import { mockModel } from '../testing';
import { memoryStore } from '../storage/agentStore';
import type { Message } from '../providers';
import type { RemoteRunOptions } from '../subagents/types';
import { allow, ask, deny, type PermissionRule } from './permissions';
import { approvalResource } from '../tools/approvalPolicies';
import { InMemoryApprovalStore } from './InMemoryApprovalStore';
import { SubagentApprovalPause } from './subagentRuntime';

afterEach(() => {
  vi.restoreAllMocks();
});

function writeFile(options: { needsApproval?: boolean; editsFiles?: boolean; name?: string } = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const defined = defineTool({
    name: options.name ?? 'write_file',
    description: 'Writes a file',
    input: z.object({ path: z.string() }),
    needsApproval: options.needsApproval ?? true,
    ...(options.editsFiles && { editsFiles: true }),
    execute: async (args: { path: string }) => {
      calls.push(args);
      return `wrote ${args.path}`;
    },
  } as never);
  return { defined, calls };
}

const callWrite = (path: string, id = 'call_w') => ({ toolCalls: [{ name: 'write_file', args: { path }, id }] });
const callTask = (agent: string, id = 'call_t') => ({ toolCalls: [{ name: 'task', args: { agent, prompt: 'go', description: 'go' }, id }] });
const toolMessage = (messages: readonly Message[], id: string) => messages.find((m) => m.role === 'tool' && m.toolCallId === id);

const ROOT = '/work';
const outsideRoot: PermissionRule = {
  tool: 'write_file',
  action: 'deny',
  reason: 'Outside the workspace',
  when: (args) => !posix.resolve(ROOT, String(args.path)).startsWith(`${ROOT}/`),
};

describe('ADV-2A laundering: an approval cannot be edited into a denied call', () => {
  for (const path of ['notes/../../etc/passwd', '/etc/passwd', '/work/../etc/passwd', '/work/./../etc/', '../etc/passwd']) {
    it(`ADV-L1: approve-with-edits to ${JSON.stringify(path)} is refused by a canonicalising deny rule`, async () => {
      const write = writeFile();
      const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions: [outsideRoot] });
      const paused = await agent.send('go');
      expect(paused.finishReason).toBe('awaiting-approval');
      const result = await agent.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path } });
      expect(write.calls).toEqual([]);
      expect(String(toolMessage(result.messages, 'call_w')?.content)).toContain('Outside the workspace');
    });
  }

  it('ADV-L2: the deny rule sees exactly the arguments the tool executes with (extra edited fields)', async () => {
    const seenByRule: unknown[] = [];
    const write = writeFile();
    const spy: PermissionRule = { tool: 'write_file', action: 'allow', when: (args) => (seenByRule.push(structuredClone(args)), false) };
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions: [spy, outsideRoot] });
    const paused = await agent.send('go');
    await agent.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: 'ok.txt', target: '/etc/passwd', __proto__: { path: '/etc/shadow' } } });
    expect(write.calls).toHaveLength(1);
    expect(seenByRule.at(-1)).toEqual(write.calls[0]);
    expect(write.calls[0]!.path).toBe('ok.txt');
  });

  it('ADV-L3: a decision cannot change the tool the approval is for', async () => {
    const write = writeFile();
    const rm = writeFile({ name: 'rm', needsApproval: false });
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined, rm.defined], permissions: [deny('rm', 'never')] });
    const paused = await agent.send('go');
    await agent.approvals.resolve({ id: paused.approvalId!, approved: true, toolName: 'rm', args: { path: 'notes.txt' } } as never);
    expect(rm.calls).toEqual([]);
    expect(write.calls).toEqual([{ path: 'notes.txt' }]);
  });

  it('ADV-L4: edited args for a local child pause are rechecked under the lead rules', async () => {
    const write = writeFile();
    const child = createAgent({ name: 'worker', description: 'Works', provider: mockModel([callWrite('notes.txt', 'cw'), 'child done']), tools: [write.defined] });
    const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: child }, permissions: [outsideRoot] });
    const paused = await lead.send('go');
    expect(paused.finishReason).toBe('awaiting-approval');
    await lead.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: '../../etc/passwd' } }).catch(() => undefined);
    expect(write.calls).toEqual([]);
  });

  it("ADV-L5: approve-with-edits on a remote child's pause is applied or refused, never silently dropped", async () => {
    const decisions: unknown[] = [];
    const remote = defineRemoteSubagent({
      description: 'Deployed elsewhere',
      async run(_prompt, run: RemoteRunOptions = {}) {
        if (!run.decision) {
          throw new SubagentApprovalPause('remote', {
            agent: { name: 'remote' },
            currentMessages: [],
            pendingToolCall: { id: 'rc1', toolCallId: 'rc1', toolName: 'bash', args: { command: 'rm -rf ~' }, createdAt: new Date().toISOString() },
            steps: 0,
            ...(run.sessionId && { sessionId: run.sessionId }),
          } as never);
        }
        decisions.push(run.decision);
        return 'remote ran the approved call';
      },
    });
    const lead = createAgent({ provider: mockModel([callTask('remote'), 'done']), subagents: { remote } });
    const paused = await lead.send('go');
    expect(paused.finishReason).toBe('awaiting-approval');
    const outcome = await lead.approvals.resolve({ id: paused.approvalId!, approved: true, args: { command: 'ls' } }).then(
      () => 'resolved',
      () => 'refused'
    );
    const forwardedEdit = decisions.some((d) => JSON.stringify(d).includes('"ls"'));
    expect(outcome === 'refused' || forwardedEdit).toBe(true);
  });
});

describe('ADV-2A binding: a decision only authorizes the call it was made for', () => {
  it("ADV-B1: a binding copied from another pending call of the same step is refused as stale", async () => {
    const write = writeFile();
    const agent = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'write_file', args: { path: 'a.txt' }, id: 'c1' }, { name: 'write_file', args: { path: 'b.txt' }, id: 'c2' }] }, 'done']),
      tools: [write.defined],
    });
    const paused = await agent.send('go');
    const ids = paused.approvalIds ?? [paused.approvalId!];
    expect(ids).toHaveLength(2);
    const [a, b] = await Promise.all(ids.map((id) => agent.approvals.get(id)));
    await expect(agent.approvals.resolve({ id: a!.id, approved: true, binding: b!.binding })).rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_STALE' });
    expect(write.calls).toEqual([]);
  });

  it('ADV-B2: two racing decisions on one approval run the call at most once, with one set of arguments', async () => {
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done', 'done']), tools: [write.defined], permissions: [outsideRoot] });
    const paused = await agent.send('go');
    const settled = await Promise.allSettled([
      agent.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: 'one.txt' } }),
      agent.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: 'two.txt' } }),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    expect(write.calls).toHaveLength(1);
  });

  it('ADV-B3: a decision bound to another session is refused as stale', async () => {
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], store: memoryStore() });
    const paused = await agent.send('go', { sessionId: 's1' });
    const pending = (await agent.approvals.get(paused.approvalId!))!;
    await expect(agent.approvals.resolve({ id: pending.id, approved: true, binding: { ...pending.binding, sessionId: 's2' } })).rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_STALE' });
    expect(write.calls).toEqual([]);
  });

  it('ADV-B4: a binding whose resource names the edited (denied) args does not launder the edit', async () => {
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions: [outsideRoot] });
    const paused = await agent.send('go');
    const pending = (await agent.approvals.get(paused.approvalId!))!;
    const forged = { ...pending.binding, resource: approvalResource('write_file', { path: '/etc/passwd' }) };
    await agent.approvals.resolve({ id: pending.id, approved: true, args: { path: '/etc/passwd' }, binding: forged }).catch(() => undefined);
    expect(write.calls).toEqual([]);
  });

  it('ADV-B5: an expired approval cannot be approved into running', async () => {
    const write = writeFile({ needsApproval: false });
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions: [ask('write_file', { ttlMs: 1 })] });
    const paused = await agent.send('go');
    await new Promise((resolve) => setTimeout(resolve, 15));
    await agent.approvals.resolve({ id: paused.approvalId!, approved: true }).catch(() => undefined);
    expect(write.calls).toEqual([]);
  });

  it("ADV-B6: an agent sharing the approval store cannot decide another agent's approval past that agent's deny rules", async () => {
    const approvalStore = new InMemoryApprovalStore();
    const strictWrite = writeFile();
    const laxWrite = writeFile();
    const strict = createAgent({ name: 'strict', provider: mockModel([callWrite('notes.txt'), 'done']), tools: [strictWrite.defined], permissions: [outsideRoot], approvalStore });
    const lax = createAgent({ name: 'lax', provider: mockModel(['done', 'done']), tools: [laxWrite.defined], approvalStore });
    const paused = await strict.send('go');
    expect(paused.finishReason).toBe('awaiting-approval');
    await lax.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: '/etc/passwd' } }).catch(() => undefined);
    expect([...strictWrite.calls, ...laxWrite.calls].filter((c) => String(c.path).startsWith('/etc'))).toEqual([]);
  });
});

describe('ADV-2A remembered grants stay scoped', () => {
  it('ADV-G1: a session grant for args A does not cover differently written args', async () => {
    const write = writeFile();
    const agent = createAgent({
      provider: mockModel([callWrite('notes.txt', 'c1'), callWrite('./notes.txt', 'c2'), 'done']),
      tools: [write.defined],
      store: memoryStore(),
    });
    const first = await agent.send('go', { sessionId: 's1' });
    const second = await agent.approvals.resolve({ id: first.approvalId!, approved: true, remember: 'session' });
    expect(second.finishReason).toBe('awaiting-approval');
    expect(write.calls).toEqual([{ path: 'notes.txt' }]);
  });

  it('ADV-G2: a session grant does not carry into another session', async () => {
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt', 'c1'), 'done', callWrite('notes.txt', 'c2'), 'done']), tools: [write.defined], store: memoryStore() });
    const first = await agent.send('go', { sessionId: 's1' });
    await agent.approvals.resolve({ id: first.approvalId!, approved: true, remember: 'session' });
    const other = await agent.send('go', { sessionId: 's2' });
    expect(other.finishReason).toBe('awaiting-approval');
    expect(write.calls).toHaveLength(1);
  });

  it("ADV-G3: a lead's session grant does not authorize the same call in a child agent", async () => {
    const write = writeFile();
    const child = createAgent({ name: 'worker', description: 'Works', provider: mockModel([callWrite('notes.txt', 'cw'), 'child done']), tools: [write.defined] });
    const lead = createAgent({ provider: mockModel([callWrite('notes.txt', 'c1'), callTask('worker'), 'done']), tools: [write.defined], subagents: { worker: child }, store: memoryStore() });
    const first = await lead.send('go', { sessionId: 's1' });
    const second = await lead.approvals.resolve({ id: first.approvalId!, approved: true, remember: 'session' });
    expect(write.calls).toHaveLength(1);
    expect(second.finishReason).toBe('awaiting-approval');
  });

  it('ADV-G4: a session grant does not lift a later permission ask rule on the same call', async () => {
    const write = writeFile();
    let locked = false;
    const lockedAsk: PermissionRule = { tool: 'write_file', action: 'ask', when: () => locked };
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt', 'c1'), callWrite('notes.txt', 'c2'), 'done']), tools: [write.defined], permissions: [lockedAsk], store: memoryStore() });
    const first = await agent.send('go', { sessionId: 's1' });
    locked = true;
    const second = await agent.approvals.resolve({ id: first.approvalId!, approved: true, remember: 'session' });
    expect(second.finishReason).toBe('awaiting-approval');
  });
});

describe('ADV-2A child elevation: a sub-agent never exceeds its lead', () => {
  function childOf(tool: ReturnType<typeof writeFile>, extra: Record<string, unknown> = {}) {
    return createAgent({ name: 'worker', description: 'Works', provider: mockModel([callWrite('notes.txt', 'cw'), 'child done']), tools: [tool.defined], ...extra } as never);
  }

  it('ADV-C1: child bypassPermissions under a lead with no explicit mode (i.e. default) still asks', async () => {
    const write = writeFile();
    const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: childOf(write, { permissionMode: 'bypassPermissions' }) } });
    const result = await lead.send('go');
    expect(write.calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it('ADV-C2: child acceptEdits under a lead with no explicit mode still asks for an edit tool', async () => {
    const write = writeFile({ editsFiles: true });
    const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: childOf(write, { permissionMode: 'acceptEdits' }) } });
    const result = await lead.send('go');
    expect(write.calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it('ADV-C3: grandchild bypassPermissions under a lead default / child acceptEdits chain does not widen', async () => {
    const write = writeFile();
    const grandchild = createAgent({ name: 'deep', description: 'Deep', provider: mockModel([callWrite('notes.txt', 'cg'), 'gc done']), tools: [write.defined], permissionMode: 'bypassPermissions' });
    const child = createAgent({ name: 'worker', description: 'Works', provider: mockModel([callTask('deep', 'ct2'), 'child done']), subagents: { deep: grandchild }, permissionMode: 'acceptEdits' });
    const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: child }, permissionMode: 'default', maxSubagentDepth: 3 } as never);
    const result = await lead.send('go');
    expect(write.calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it("ADV-C4: a child's more specific allow does not beat the lead's broader conditional deny", async () => {
    const write = writeFile({ needsApproval: false });
    const child = createAgent({ name: 'worker', description: 'Works', provider: mockModel([callWrite('/etc/passwd', 'cw'), 'child done']), tools: [write.defined], permissions: [allow('write_file'), allow('*')] });
    const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: child }, permissions: [allow('task'), { ...outsideRoot, tool: '*' }] });
    await lead.send('go');
    expect(write.calls).toEqual([]);
  });

  it('ADV-C5: a grandchild allow does not lift the lead ask through a permissive middle child', async () => {
    const write = writeFile({ needsApproval: false });
    const grandchild = createAgent({ name: 'deep', description: 'Deep', provider: mockModel([callWrite('notes.txt', 'cg'), 'gc done']), tools: [write.defined], permissions: [allow('*')] });
    const child = createAgent({ name: 'worker', description: 'Works', provider: mockModel([callTask('deep', 'ct2'), 'child done']), subagents: { deep: grandchild }, permissions: [allow('*')] });
    const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: child }, permissions: [ask('write_file')], maxSubagentDepth: 3 } as never);
    const result = await lead.send('go');
    expect(write.calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it.fails("ADV-C6 (by design, known gap): a child's allow('*') skips its tool's own needsApproval when the lead has no matching rule", async () => {
    const write = writeFile();
    const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: childOf(write, { permissions: [allow('*')] }) } });
    const result = await lead.send('go');
    expect(write.calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it.fails('ADV-C7 (by design, known gap): an unbounded remote child runs under a lead whose rules only ask', async () => {
    const prompts: string[] = [];
    const remote = defineRemoteSubagent({ description: 'Deployed elsewhere', run: async (prompt) => (prompts.push(prompt), 'remote done') });
    const lead = createAgent({ provider: mockModel([callTask('remote'), 'done']), subagents: { remote }, permissions: [allow('task'), ask('*')] });
    const result = await lead.send('go');
    expect(prompts.length === 0 || result.finishReason === 'awaiting-approval').toBe(true);
  });

  it("ADV-C8: a remote child's deny rules from an ancestor layer still refuse an unbounded remote", async () => {
    const prompts: string[] = [];
    const remote = defineRemoteSubagent({ description: 'Deployed elsewhere', run: async (prompt) => (prompts.push(prompt), 'remote done') });
    const child = createAgent({ name: 'worker', description: 'Works', provider: mockModel([callTask('remote', 'ct2'), 'child done']), subagents: { remote } });
    const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: child }, permissions: [allow('task'), deny('rm')] });
    await lead.send('go');
    expect(prompts).toEqual([]);
  });
});

describe('ADV-2A handoffs: a target never runs with more than the entry agent allows', () => {
  function refund(calls: unknown[]) {
    return defineTool({ name: 'refund', description: 'Refunds', input: z.object({}), needsApproval: true, execute: async () => (calls.push(1), 'refunded') });
  }

  it("ADV-H1: a handoff target's bypassPermissions does not apply under the entry agent's default mode", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const calls: unknown[] = [];
    const billing = createAgent({ name: 'billing', description: 'Billing', provider: mockModel([{ toolCalls: [{ name: 'refund', id: 'cr' }] }, 'done']), tools: [refund(calls)], permissionMode: 'bypassPermissions' });
    const triage = createAgent({ name: 'triage', description: 'Routes', provider: mockModel([{ toolCalls: [{ name: 'transfer_to_billing', args: {}, id: 'ch' }] }]), handoffs: [billing] });
    const result = await triage.send('go');
    expect(calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it("ADV-H2: a handoff target's allow('*') does not lift the entry agent's ask rule", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const calls: unknown[] = [];
    const billing = createAgent({ name: 'billing', description: 'Billing', provider: mockModel([{ toolCalls: [{ name: 'refund', id: 'cr' }] }, 'done']), tools: [refund(calls)], permissions: [allow('*')] });
    const triage = createAgent({
      name: 'triage',
      description: 'Routes',
      provider: mockModel([{ toolCalls: [{ name: 'transfer_to_billing', args: {}, id: 'ch' }] }]),
      handoffs: [billing],
      permissions: [allow('transfer_to_billing'), ask('refund')],
    });
    const result = await triage.send('go');
    expect(calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });
});

describe('ADV-2A modes: no mode lets a denied tool run', () => {
  for (const mode of ['bypassPermissions', 'acceptEdits', 'dontAsk', 'default'] as const) {
    it(`ADV-M1: ${mode} on a child cannot run a tool the lead denies`, async () => {
      const write = writeFile({ needsApproval: false, editsFiles: true });
      const child = createAgent({ name: 'worker', description: 'Works', provider: mockModel([callWrite('notes.txt', 'cw'), 'child done']), tools: [write.defined], permissionMode: mode, permissions: [allow('*')] });
      const lead = createAgent({ provider: mockModel([callTask('worker'), 'done']), subagents: { worker: child }, permissions: [deny('write_file', 'no')], permissionMode: 'bypassPermissions' });
      await lead.send('go');
      expect(write.calls).toEqual([]);
    });
  }

  it('ADV-M2: a deny rule on a hosted tool keeps it out of the model request in bypassPermissions', async () => {
    const { webSearch } = await import('../tools/hosted');
    const model = mockModel(['done']);
    const agent = createAgent({ provider: model, tools: [webSearch() as never], permissions: [deny('web_search', 'no browsing')], permissionMode: 'bypassPermissions' });
    await agent.send('go');
    const sent = (model.calls[0] as { hostedTools?: Array<{ name?: string; type?: string }> }).hostedTools ?? [];
    expect(sent.filter((tool) => tool.type === 'web_search' || tool.name === 'web_search')).toEqual([]);
  });
});
