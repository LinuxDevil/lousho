import { describe, it, expect } from 'vitest';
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
    expect(outcome).toBeDefined();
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

  it('S5.2-h: the stricter mode of parent and child applies', () => {
    const mode = (lead: PermissionMode, own: PermissionMode) => permissionModeOf({ permissionMode: inheritPermissionMode(lead, own) });
    expect(mode('default', 'bypassPermissions')).toBe('default');
    expect(mode('acceptEdits', 'dontAsk')).toBe('dontAsk');
    expect(mode('bypassPermissions', 'plan')).toBe('plan');
    expect(mode('plan', 'acceptEdits')).toBe('plan');
    expect(mode('dontAsk', 'default')).toBe('dontAsk');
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

describe('S5.2-k: modes narrow authority, never widen it', () => {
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

  it('SEC-07: toolErrorResult redacts a credential in the message', () => {
    expect(toolErrorResult({ toolName: 't', error: new Error(`key ${SECRET}`) }).message).toBe('key [redacted]');
  });
});
