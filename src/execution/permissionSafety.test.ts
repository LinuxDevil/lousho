import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { createAgent } from '../createAgent';
import { defineTool } from '../tools/defineTool';
import { defineRemoteSubagent } from '../subagents/remoteAgent';
import { mockModel } from '../testing';
import { memoryStore } from '../storage/agentStore';
import type { ApprovalOutcome, ApprovalCheckContext } from '../types';
import type { Message } from '../providers';
import {
  allow,
  ask,
  deny,
  inheritPermissionMode,
  intersectPermissions,
  checkPermission,
  permissionModeOf,
  permissionPolicyVersion,
  type PermissionMode,
  type PermissionRule,
} from './permissions';
import { approvalMarker, approvalResource, rememberedApproval } from '../tools/approvalPolicies';
import { staleApprovalField } from './ApprovalGate';
import { toolErrorResult } from './toolErrors';
import { AgentExecutor } from './AgentExecutor';
import { ToolRegistry } from '../tools';
import { GuardrailError } from './ioGuardrails';
import { SubagentApprovalPause } from './subagentRuntime';
import { InMemoryApprovalStore } from './InMemoryApprovalStore';
import { codeInterpreter, webSearch } from '../tools/hosted';

const SECRET = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234';

function writeFile(needsApproval: boolean | ((args: { path: string }, ctx: ApprovalCheckContext) => ApprovalOutcome) = true) {
  const calls: Array<{ path: string }> = [];
  const defined = defineTool({
    name: 'write_file',
    description: 'Writes a file',
    input: z.object({ path: z.string() }),
    needsApproval: needsApproval as never,
    execute: async (args) => {
      calls.push(args);
      return `wrote ${args.path}`;
    },
  });
  return { defined, calls };
}

const callWrite = (path: string, id = 'call_w') => ({ toolCalls: [{ name: 'write_file', args: { path }, id }] });

const noEtc: PermissionRule = { tool: 'write_file', action: 'deny', reason: 'No system files', when: (args) => String(args.path).startsWith('/etc') };

function toolMessage(messages: readonly Message[], toolCallId: string): Message | undefined {
  return messages.find((m) => m.role === 'tool' && m.toolCallId === toolCallId);
}

describe('S5.2-e: an approval is rechecked on its final arguments', () => {
  it('S5.2-e: approve with edits to a denied path is denied, not run', async () => {
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions: [noEtc] });

    const paused = await agent.send('go');
    expect(paused.finishReason).toBe('awaiting-approval');
    const result = await agent.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: '/etc/passwd' } });

    expect(write.calls).toEqual([]);
    const message = toolMessage(result.messages, 'call_w');
    expect(message?.isError).toBe(true);
    expect(String(message?.content)).toContain('No system files');
  });

  it('S5.2-f: a hard deny beats an approval and bypassPermissions after the policy changed', async () => {
    const write = writeFile();
    let locked = false;
    let mode: PermissionMode = 'default';
    const lock: PermissionRule = { tool: 'write_file', action: 'deny', reason: 'Locked', when: () => locked };
    const agent = createAgent({
      provider: mockModel([callWrite('notes.txt'), 'done']),
      tools: [write.defined],
      permissions: [lock],
      permissionMode: () => mode,
    });

    const paused = await agent.send('go');
    locked = true;
    mode = 'bypassPermissions';
    const result = await agent.approvals.resolve({ id: paused.approvalId!, approved: true });

    expect(write.calls).toEqual([]);
    expect(String(toolMessage(result.messages, 'call_w')?.content)).toContain('Locked');
  });

  it("S5.2-e: the tool's own deny applies to edited arguments", async () => {
    const write = writeFile((args) => (args.path.startsWith('/etc') ? { deny: 'outside the workspace' } : 'ask'));
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined] });

    const paused = await agent.send('go');
    const result = await agent.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: '/etc/hosts' } });

    expect(write.calls).toEqual([]);
    expect(String(toolMessage(result.messages, 'call_w')?.content)).toContain('outside the workspace');
  });

  it('S5.2-e: edited arguments pass the tool guardrails again', async () => {
    const write = writeFile();
    const agent = createAgent({
      provider: mockModel([callWrite('notes.txt'), 'done']),
      tools: [write.defined],
      guardrails: { tools: [{ name: 'no-etc', check: ({ text }) => (text.includes('/etc') ? { ok: false, reason: 'system path' } : { ok: true }) }] },
    });

    const paused = await agent.send('go');
    const outcome = await agent.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: '/etc/shadow' } }).catch((error: unknown) => error);

    expect(write.calls).toEqual([]);
    expect(outcome).toBeInstanceOf(GuardrailError);
    expect(outcome).toMatchObject({ code: 'LOUSHO_GUARDRAIL_TRIPPED', guardrail: { name: 'no-etc', reason: 'system path' } });
  });

  it('S5.2-e: in a group of two approvals, the one edited to a denied path is denied and the other runs', async () => {
    const write = writeFile();
    const agent = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'write_file', args: { path: 'a.txt' }, id: 'c1' }, { name: 'write_file', args: { path: 'b.txt' }, id: 'c2' }] }, 'done']),
      tools: [write.defined],
      permissions: [noEtc],
    });

    const paused = await agent.send('go');
    expect(paused.approvalIds).toHaveLength(2);
    const pending = await Promise.all(paused.approvalIds!.map((id) => agent.approvals.get(id)));
    const result = await agent.approvals.resolveAll(
      pending.map((p) => (p!.toolCallId === 'c1' ? { id: p!.id, approved: true, args: { path: '/etc/passwd' } } : { id: p!.id, approved: true }))
    );

    expect(write.calls).toEqual([{ path: 'b.txt' }]);
    expect(toolMessage(result.messages, 'c1')?.isError).toBe(true);
    expect(String(toolMessage(result.messages, 'c1')?.content)).toContain('No system files');
    expect(toolMessage(result.messages, 'c2')?.isError).not.toBe(true);
  });

  it('S5.2-f: a handoff call whose deny rule turns on after the pause is denied on resume', async () => {
    let locked = false;
    const billingModel = mockModel(['Billing here.']);
    const billing = createAgent({ name: 'billing', description: 'Answers billing questions', provider: billingModel });
    const triage = createAgent({
      name: 'triage',
      description: 'Routes the user',
      provider: mockModel([{ toolCalls: [{ name: 'transfer_to_billing', args: { reason: 'billing' }, id: 'call_h' }] }, 'done']),
      handoffs: [billing],
      permissions: [{ tool: 'transfer_to_billing', action: 'deny', reason: 'Billing is closed', when: () => locked }, ask('transfer_to_billing')],
    });

    const paused = await triage.send('Refund me');
    expect(paused.finishReason).toBe('awaiting-approval');
    locked = true;
    const result = await triage.approvals.resolve({ id: paused.approvalId!, approved: true });

    expect(billingModel.calls).toHaveLength(0);
    expect(result.agentName).toBe('triage');
    const refused = toolMessage(result.messages, 'call_h');
    expect(refused?.isError).toBe(true);
    expect(String(refused?.content)).toContain('Billing is closed');
  });

  it('S5.2-e: an unchanged approval under an unchanged policy still runs', async () => {
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions: [noEtc] });

    const paused = await agent.send('go');
    await agent.approvals.resolve({ id: paused.approvalId!, approved: true });

    expect(write.calls).toEqual([{ path: 'notes.txt' }]);
  });
});

describe('S5.2-h / SEC-05: a child agent never exceeds its parent', () => {
  function lookupTool(name: string, needsApproval = false) {
    const calls: unknown[] = [];
    const defined = defineTool({
      name,
      description: `The ${name} tool`,
      input: z.object({}),
      needsApproval,
      execute: async () => {
        calls.push(name);
        return `${name} ran`;
      },
    });
    return { defined, calls };
  }

  it("SEC-05: a child's deny holds even when the parent allows everything", async () => {
    const shell = lookupTool('shell');
    const child = createAgent({
      name: 'worker',
      description: 'Works',
      provider: mockModel([{ toolCalls: [{ name: 'shell' }] }, 'done']),
      tools: [shell.defined],
      permissions: [deny('shell', 'Not here')],
    });
    const lead = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'worker', prompt: 'go', description: 'go' } }] }, 'done']),
      subagents: { worker: child },
      permissions: [allow('*')],
    });

    await lead.send('go');

    expect(shell.calls).toEqual([]);
  });

  it("SEC-05: a child's allow cannot lift the parent's ask", async () => {
    const shell = lookupTool('shell');
    const child = createAgent({
      name: 'worker',
      description: 'Works',
      provider: mockModel([{ toolCalls: [{ name: 'shell' }] }, 'done']),
      tools: [shell.defined],
      permissions: [allow('*')],
    });
    const lead = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'worker', prompt: 'go', description: 'go' } }] }, 'done']),
      subagents: { worker: child },
      permissions: [ask('shell')],
    });

    const result = await lead.send('go');

    expect(shell.calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it("SEC-05: a child's bypassPermissions cannot widen the lead's default mode", async () => {
    const shell = lookupTool('shell', true);
    const child = createAgent({
      name: 'worker',
      description: 'Works',
      provider: mockModel([{ toolCalls: [{ name: 'shell' }] }, 'done']),
      tools: [shell.defined],
      permissionMode: 'bypassPermissions',
    });
    const lead = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'worker', prompt: 'go', description: 'go' } }] }, 'done']),
      subagents: { worker: child },
      permissionMode: 'default',
    });

    const result = await lead.send('go');

    expect(shell.calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it("SEC-05: a child's allow does not drop the tool's own needsApproval when the parent has no matching rule", async () => {
    const shell = lookupTool('shell', true);
    const child = createAgent({
      name: 'worker',
      description: 'Works',
      provider: mockModel([{ toolCalls: [{ name: 'shell' }] }, 'done']),
      tools: [shell.defined],
      permissions: [allow('*')],
    });
    const lead = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'worker', prompt: 'go', description: 'go' } }] }, 'done']),
      subagents: { worker: child },
      permissions: [],
    });

    const result = await lead.send('go');

    expect(shell.calls).toEqual([]);
    expect(result.finishReason).toBe('awaiting-approval');
  });

  it("SEC-05: a handoff target's deny holds when the lead allows everything", async () => {
    const rm = lookupTool('rm');
    const target = createAgent({
      name: 'cleaner',
      description: 'Cleans up',
      provider: mockModel([{ toolCalls: [{ name: 'rm', id: 'call_rm' }] }, 'done']),
      tools: [rm.defined],
      permissions: [deny('rm', 'Never rm')],
    });
    const lead = createAgent({
      name: 'lead',
      description: 'Routes',
      provider: mockModel([{ toolCalls: [{ name: 'transfer_to_cleaner', args: {}, id: 'call_h' }] }]),
      handoffs: [target],
      permissions: [allow('*')],
    });

    const result = await lead.send('go');

    expect(result.agentName).toBe('cleaner');
    expect(rm.calls).toEqual([]);
    expect(String(toolMessage(result.messages, 'call_rm')?.content)).toContain('Never rm');
  });

  it("S5.2-h: an allow decides only when the outermost parent's rules allow the call", async () => {
    const decide = (rules: readonly PermissionRule[] | undefined) => checkPermission({ permissions: rules }, { toolName: 'shell', toolCallId: 'c', args: {} });
    expect(await decide(intersectPermissions([], [allow('*')]))).toMatchObject({ decision: 'default' });
    expect(await decide(intersectPermissions(intersectPermissions([allow('read')], [allow('*')]), [allow('shell')]))).toMatchObject({ decision: 'default' });
    expect(await decide(intersectPermissions([allow('*')], [allow('read')]))).toMatchObject({ decision: 'allow', rule: { index: 0 } });
    expect(await decide(intersectPermissions([allow('shell')], [allow('*')]))).toMatchObject({ decision: 'allow', rule: { index: 0 } });
    expect(await decide(intersectPermissions([], [ask('shell')]))).toMatchObject({ decision: 'ask' });
  });

  it('S5.2-h: the stricter mode of parent and child applies', () => {
    const mode = (lead: PermissionMode, own: PermissionMode) => permissionModeOf({ permissionMode: inheritPermissionMode(lead, own) });
    expect(mode('default', 'bypassPermissions')).toBe('default');
    expect(mode('acceptEdits', 'dontAsk')).toBe('dontAsk');
    expect(mode('bypassPermissions', 'plan')).toBe('plan');
    expect(mode('plan', 'acceptEdits')).toBe('plan');
    expect(mode('dontAsk', 'default')).toBe('dontAsk');
    expect(permissionModeOf({ permissionMode: inheritPermissionMode(undefined, 'bypassPermissions') })).toBe('default');
    expect(permissionModeOf({ permissionMode: inheritPermissionMode(undefined, 'plan') })).toBe('plan');
  });

  it('S5.2-h: intersected rules are deny-wins, then ask, then allow, with indexes across both', async () => {
    const rules = intersectPermissions([allow('*')], [ask('shell'), deny('rm', 'No')])!;
    const decide = (toolName: string) => checkPermission({ permissions: rules }, { toolName, toolCallId: 'c', args: {} });
    expect(await decide('rm')).toMatchObject({ decision: 'deny', rule: { index: 2, reason: 'No' } });
    expect(await decide('shell')).toMatchObject({ decision: 'ask', rule: { index: 1 } });
    expect(await decide('read')).toMatchObject({ decision: 'allow', rule: { index: 0 } });
    const nested = intersectPermissions(rules, [allow('rm')])!;
    expect(await checkPermission({ permissions: nested }, { toolName: 'rm', toolCallId: 'c', args: {} })).toMatchObject({ decision: 'deny' });
  });

  it('S11-15: a remote child is refused when the lead has deny rules it cannot be held to', async () => {
    const prompts: string[] = [];
    const remote = defineRemoteSubagent({
      description: 'Deployed elsewhere',
      async run(prompt) {
        prompts.push(prompt);
        return 'remote done';
      },
    });
    const lead = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'remote', prompt: 'go', description: 'go' }, id: 'call_t' }] }, 'done']),
      subagents: { remote },
      permissions: [deny('rm')],
    });

    const result = await lead.send('go');

    expect(prompts).toEqual([]);
    expect(String(toolMessage(result.messages, 'call_t')?.content)).toContain('cannot be held to them');
  });

  it('S11-15: a remote child is refused when the lead has ask rules it cannot be held to', async () => {
    const prompts: string[] = [];
    const remote = defineRemoteSubagent({
      description: 'Deployed elsewhere',
      async run(prompt) {
        prompts.push(prompt);
        return 'remote done';
      },
    });
    const lead = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'remote', prompt: 'go', description: 'go' }, id: 'call_t' }] }, 'done']),
      subagents: { remote },
      permissions: [ask('rm')],
    });

    const result = await lead.send('go');

    expect(prompts).toEqual([]);
    expect(String(toolMessage(result.messages, 'call_t')?.content)).toContain('deny or ask for some calls');
  });

  it("S5.2-e: approving a remote child's pause with edited arguments is refused and the approval stays pending", async () => {
    const decisions: unknown[] = [];
    const remote = defineRemoteSubagent({
      description: 'Deployed elsewhere',
      async run(_prompt, run = {}) {
        if (!run.decision) {
          throw new SubagentApprovalPause('remote', {
            agent: { name: 'remote' },
            currentMessages: [],
            pendingToolCall: { id: 'rc1', toolCallId: 'rc1', toolName: 'bash', args: { command: 'rm -rf ~' }, createdAt: new Date().toISOString() },
            steps: 0,
          } as never);
        }
        decisions.push(run.decision);
        return 'remote ran';
      },
    });
    const lead = createAgent({ provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'remote', prompt: 'go', description: 'go' }, id: 'call_t' }] }, 'done']), subagents: { remote } });

    const paused = await lead.send('go');
    await expect(lead.approvals.resolve({ id: paused.approvalId!, approved: true, args: { command: 'ls' } })).rejects.toMatchObject({ code: 'LOUSHO_CONFIG_INVALID' });
    expect(decisions).toEqual([]);
    expect(await lead.approvals.get(paused.approvalId!)).toBeDefined();

    await lead.approvals.resolve({ id: paused.approvalId!, approved: true });
    expect(decisions).toEqual([{ approvalId: 'rc1', approved: true }]);
  });

  it('S11-15: an unrestricted lead still delegates to a remote child', async () => {
    const remote = defineRemoteSubagent({ description: 'Deployed elsewhere', run: async () => `key ${SECRET}` });
    const lead = createAgent({
      provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'remote', prompt: 'go', description: 'go' }, id: 'call_t' }] }, 'done']),
      subagents: { remote },
    });

    const result = await lead.send('go');

    const content = String(toolMessage(result.messages, 'call_t')?.content);
    expect(content).toContain('key [redacted]');
    expect(content).not.toContain(SECRET);
  });
});

describe('S5.2-a / S5.2-i / SEC-01 / SEC-02: approvals are scoped grants', () => {
  it('SEC-01: an always-approved call does not authorize an unrelated one', async () => {
    const write = writeFile();
    const agent = createAgent({
      provider: mockModel([callWrite('notes.txt', 'c1'), callWrite('notes.txt', 'c2'), callWrite('/home/secrets', 'c3'), 'done']),
      tools: [write.defined],
      store: memoryStore(),
    });

    const first = await agent.send('go', { sessionId: 's1' });
    const second = await agent.approvals.resolve({ id: first.approvalId!, approved: true, remember: 'session' });

    expect(write.calls).toEqual([{ path: 'notes.txt' }, { path: 'notes.txt' }]);
    expect(second.finishReason).toBe('awaiting-approval');
    expect((await agent.approvals.get(second.approvalId!))?.args).toEqual({ path: '/home/secrets' });
  });

  it('S5.2-a: a remembered grant does not survive a change of the permission rules', () => {
    const before = permissionPolicyVersion([allow('read')]);
    const after = permissionPolicyVersion([allow('read'), deny('write_file')]);
    const messages: Message[] = [
      { role: 'tool', toolName: 'write_file', toolCallId: 'c1', content: 'ok', metadata: approvalMarker({ path: 'a' }, { remember: 'session', policy: before }) },
    ];
    expect(rememberedApproval(messages, 'write_file', { path: 'a' }, before)).toBe(true);
    expect(rememberedApproval(messages, 'write_file', { path: 'a' }, after)).toBe(false);
    expect(rememberedApproval(messages, 'write_file', { path: 'b' }, before)).toBe(false);
    expect(rememberedApproval(messages, 'other_tool', { path: 'a' }, before)).toBe(false);
  });

  it('S5.2-i: a pause records its binding: session, tool, canonical resource and policy version', async () => {
    const write = writeFile();
    const permissions = [ask('write_file')];
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions, store: memoryStore() });

    const paused = await agent.send('go', { sessionId: 's1' });
    const pending = await agent.approvals.get(paused.approvalId!);

    expect(pending?.binding).toMatchObject({
      sessionId: 's1',
      toolName: 'write_file',
      resource: approvalResource('write_file', { path: 'notes.txt' }),
      policyVersion: permissionPolicyVersion(permissions),
    });
    expect(approvalResource('write_file', { a: 1, b: 2 })).toBe(approvalResource('write_file', { b: 2, a: 1 }));
    expect(approvalResource('write_file', { a: 1 })).not.toBe(approvalResource('read_file', { a: 1 }));
  });

  it('SEC-02: a decision made for other arguments or another policy is refused as stale and leaves the approval pending', async () => {
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined] });

    const paused = await agent.send('go');
    const pending = (await agent.approvals.get(paused.approvalId!))!;
    const staleResource = { id: pending.id, approved: true, binding: { resource: approvalResource('write_file', { path: '/etc/passwd' }) } };
    await expect(agent.approvals.resolve(staleResource)).rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_STALE' });
    await expect(agent.approvals.resolve({ id: pending.id, approved: true, binding: { policyVersion: 'other' } })).rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_STALE' });
    expect(write.calls).toEqual([]);

    await agent.approvals.resolve({ id: pending.id, approved: true, binding: pending.binding });
    expect(write.calls).toEqual([{ path: 'notes.txt' }]);
  });

  it('SEC-02: a duplicate decision cannot authorize another call', async () => {
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined] });

    const paused = await agent.send('go');
    await agent.approvals.resolve({ id: paused.approvalId!, approved: true });
    await expect(agent.approvals.resolve({ id: paused.approvalId!, approved: true })).rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_NOT_FOUND' });
    expect(write.calls).toHaveLength(1);
  });

  it('S5.2-i: staleApprovalField compares only the fields the decision names, and skips unbound records', () => {
    const binding = { sessionId: 's1', toolName: 't', resource: 'r', policyVersion: 'p' };
    expect(staleApprovalField({ binding }, undefined)).toBeUndefined();
    expect(staleApprovalField({ binding }, { resource: 'r' })).toBeUndefined();
    expect(staleApprovalField({ binding }, { sessionId: 's2' })).toBe('sessionId');
    expect(staleApprovalField({}, { resource: 'x' })).toBeUndefined();
  });
});

describe('SEC-02: an approval is decided only by the agent that paused', () => {
  it('SEC-02: an agent sharing the approval store cannot decide another agent\'s approval', async () => {
    const approvalStore = new InMemoryApprovalStore();
    const write = writeFile();
    const strict = createAgent({ name: 'strict', provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions: [noEtc], approvalStore });
    const other = createAgent({ name: 'other', provider: mockModel(['done']), tools: [writeFile().defined], approvalStore });

    const paused = await strict.send('go');
    await expect(other.approvals.resolve({ id: paused.approvalId!, approved: true })).rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_STALE' });
    expect(write.calls).toEqual([]);

    await strict.approvals.resolve({ id: paused.approvalId!, approved: true });
    expect(write.calls).toEqual([{ path: 'notes.txt' }]);
  });

  for (const [label, name] of [
    ['two unnamed agents', undefined],
    ['two same-named agents', 'worker'],
  ] as const) {
    it(`ADV-B6: ${label} with different rules cannot decide each other's approvals`, async () => {
      const approvalStore = new InMemoryApprovalStore();
      const strictWrite = writeFile();
      const laxWrite = writeFile();
      const strict = createAgent({ ...(name && { name }), provider: mockModel([callWrite('notes.txt'), 'done']), tools: [strictWrite.defined], permissions: [noEtc], approvalStore });
      const lax = createAgent({ ...(name && { name }), provider: mockModel(['done']), tools: [laxWrite.defined], approvalStore });

      const paused = await strict.send('go');
      await expect(lax.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: '/etc/passwd' } })).rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_STALE' });
      expect([...strictWrite.calls, ...laxWrite.calls]).toEqual([]);
      expect(await strict.approvals.get(paused.approvalId!)).toBeDefined();
    });

    it(`ADV-B6: ${label} with the same rules can decide each other's approvals`, async () => {
      const approvalStore = new InMemoryApprovalStore();
      const firstWrite = writeFile();
      const secondWrite = writeFile();
      const first = createAgent({ ...(name && { name }), provider: mockModel([callWrite('notes.txt'), 'done']), tools: [firstWrite.defined], permissions: [noEtc], approvalStore });
      const second = createAgent({ ...(name && { name }), provider: mockModel(['done']), tools: [secondWrite.defined], permissions: [noEtc], approvalStore });

      const paused = await first.send('go');
      const result = await second.approvals.resolve({ id: paused.approvalId!, approved: true, args: { path: '/etc/passwd' } });
      expect([...firstWrite.calls, ...secondWrite.calls]).toEqual([]);
      expect(String(toolMessage(result.messages, 'call_w')?.content)).toContain('No system files');
      await expect(second.approvals.resolve({ id: paused.approvalId!, approved: true })).rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_NOT_FOUND' });
    });
  }

  it('ADV-B6: a pause saved without a policy version keeps resolving', async () => {
    const approvalStore = new InMemoryApprovalStore();
    const write = writeFile();
    const agent = createAgent({ provider: mockModel([callWrite('notes.txt'), 'done']), tools: [write.defined], permissions: [noEtc], approvalStore });
    const paused = await agent.send('go');
    const claimed = (await approvalStore.resolve(paused.approvalId!))!;
    const { policyVersion: _dropped, ...legacy } = claimed.snapshot;
    await approvalStore.save(claimed.pending, legacy);
    await agent.approvals.resolve({ id: paused.approvalId!, approved: true });
    expect(write.calls).toEqual([{ path: 'notes.txt' }]);
  });
});

describe('S5.2-k: modes narrow authority, never widen it', () => {
  it('S5.2-k: an unconditional deny on a hosted tool keeps it out of the request in every mode', async () => {
    for (const permissionMode of ['default', 'bypassPermissions', 'plan'] as const) {
      const model = mockModel(['done']);
      const agent = createAgent({ provider: model, tools: [webSearch(), codeInterpreter()], permissions: [deny('web_search')], permissionMode });
      await agent.send('go');
      const sent = (model.calls[0] as { hostedTools?: Array<{ name: string }> }).hostedTools ?? [];
      expect(sent.map((tool) => tool.name)).not.toContain('web_search');
    }
    const model = mockModel(['done']);
    const conditional = createAgent({ provider: model, tools: [webSearch()], permissions: [{ tool: 'web_search', action: 'deny', when: () => true }] });
    await conditional.send('go');
    expect(((model.calls[0] as { hostedTools?: Array<{ name: string }> }).hostedTools ?? []).map((tool) => tool.name)).toContain('web_search');
  });

  function shellTool(needsApproval: boolean | (() => ApprovalOutcome)) {
    const calls: unknown[] = [];
    const defined = defineTool({
      name: 'shell',
      description: 'Runs a command',
      input: z.object({}),
      needsApproval: needsApproval as never,
      execute: async () => {
        calls.push(1);
        return 'ran';
      },
    });
    return { defined, calls };
  }

  for (const mode of ['bypassPermissions', 'acceptEdits', 'dontAsk', 'plan'] as const) {
    it(`S5.2-k: ${mode} keeps a deny rule and the tool's own deny`, async () => {
      const ruled = shellTool(true);
      const ownDeny = shellTool(() => ({ deny: 'never' }));
      for (const [tool, permissions] of [
        [ruled, [deny('shell')]],
        [ownDeny, [allow('*')]],
      ] as const) {
        const agent = createAgent({ provider: mockModel([{ toolCalls: [{ name: 'shell' }] }, 'done']), tools: [tool.defined], permissions: [...permissions], permissionMode: mode });
        await agent.send('go');
        expect(tool.calls).toEqual([]);
      }
    });
  }

  it('S5.2-k: plan mode refuses a non-read-only tool an allow rule lets through', async () => {
    const shell = shellTool(false);
    const agent = createAgent({ provider: mockModel([{ toolCalls: [{ name: 'shell' }] }, 'done']), tools: [shell.defined], permissions: [allow('*')], permissionMode: 'plan' });
    await agent.send('go');
    expect(shell.calls).toEqual([]);
  });
});

describe('S5.3-e / SEC-07: secrets are redacted from errors, events and transcripts', () => {
  it('SEC-07: a thrown tool error reaches the transcript and the tool.error event redacted', async () => {
    const leaky = defineTool({
      name: 'leaky',
      description: 'Fails with a credential in its message',
      input: z.object({}),
      execute: async () => {
        throw new Error(`request failed with Authorization: Bearer ${SECRET}`);
      },
    });
    const toolRegistry = new ToolRegistry();
    toolRegistry.registerMany([leaky]);
    const events: unknown[] = [];
    const run = AgentExecutor.stream({
      agent: { id: 'a', name: 'A', prompt: 'p', tools: { leaky: { tool: 'leaky' } } },
      toolRegistry,
      input: 'go',
      provider: mockModel([{ toolCalls: [{ name: 'leaky', id: 'c1' }] }, 'done']),
    });
    for await (const event of run) events.push(event);
    const result = await run.result;

    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(JSON.stringify(result.messages)).not.toContain(SECRET);
    expect(JSON.stringify(events)).toContain('[redacted]');
  });

  it('SEC-07: a throwing onEvent listener is reported with its message redacted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const agent = createAgent({
        provider: mockModel(['done']),
        onEvent: () => {
          throw new Error(`telemetry rejected key ${SECRET}`);
        },
      });
      await agent.send('go');
      const warned = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('onEvent listener threw'));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('telemetry rejected key [redacted]');
      expect(warned[0]).not.toContain(SECRET);
    } finally {
      warn.mockRestore();
    }
  });

  it('SEC-07: toolErrorResult redacts a credential in the message', () => {
    expect(toolErrorResult({ toolName: 't', error: new Error(`key ${SECRET}`) }).message).toBe('key [redacted]');
  });
});
