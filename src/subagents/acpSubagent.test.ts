import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AcpAgentDefinition } from '../acp/client/AcpClient';
import { createAgent } from '../createAgent';
import { deny } from '../execution/permissions';
import { mockModel } from '../testing';
import { acpSubagent, type AcpSubagent, type AcpSubagentOptions } from './acpSubagent';

const FAKE_AGENT = path.join(__dirname, '..', 'acp', 'client', '__fixtures__', 'fakeAgent.mjs');
const definition = (mode = 'normal'): AcpAgentDefinition => ({
  id: 'fake',
  command: process.execPath,
  args: [FAKE_AGENT, mode],
  startupTimeoutMs: 15_000,
  requestTimeoutMs: 10_000,
  shutdownTimeoutMs: 2_000,
});

let root: string;
const subagents: AcpSubagent[] = [];
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'lousho-acp-sub-')));
});
afterEach(async () => {
  await Promise.all(subagents.splice(0).map((subagent) => subagent.close()));
  await rm(root, { recursive: true, force: true });
});

function coder(options: Partial<AcpSubagentOptions> = {}): AcpSubagent {
  const subagent = acpSubagent({ agent: definition(), description: 'Edits code', cwd: root, ...options });
  subagents.push(subagent);
  return subagent;
}

test('a lead delegates to an external ACP agent and gets its answer with a footer that states the outcome', async () => {
  const task = { name: 'task', args: { agent: 'coder', prompt: 'edit:src/a.ts', description: 'edit' } };
  const model = mockModel([{ toolCalls: [task] }, 'Done.']);
  const lead = createAgent({ provider: model, subagents: { coder: coder() } });
  try {
    expect((await lead.send('Fix a.ts')).text).toBe('Done.');
    const result = JSON.stringify(model.calls[1].messages.map((message) => message.content));
    expect(result).toContain('Edited src/a.ts.');
    expect(result).toContain("status 'completed', stop reason 'end_turn', 1 tool call, files it reports changing: src/a.ts");
  } finally {
    await lead.close();
  }
});

test('runTask gives the structured result, and the same session id continues the same agent session', async () => {
  const subagent = coder();
  const first = await subagent.runTask('remember:blue', { sessionId: 'task-1', taskId: 't1' });
  expect(first).toMatchObject({ taskId: 't1', agentId: 'fake', sessionId: 'task-1', status: 'completed', stopReason: 'end_turn', summary: 'noted', continued: false, toolCalls: [], claimedFiles: [] });
  const again = await subagent.runTask('recall', { sessionId: 'task-1' });
  expect(again).toMatchObject({ summary: 'recalled:blue', continued: true, remoteSessionId: first.remoteSessionId });
  const other = await subagent.runTask('recall', { sessionId: 'task-2' });
  expect(other).toMatchObject({ summary: 'recalled:nothing', continued: false });
  expect(other.remoteSessionId).not.toBe(first.remoteSessionId);
});

test('a refusal is reported as blocked, never as completed', async () => {
  const subagent = coder();
  expect(await subagent.runTask('refuse', { sessionId: 's' })).toMatchObject({ status: 'blocked', stopReason: 'refusal', summary: 'I will not do that.' });
  expect(await subagent.run('refuse', { sessionId: 's2' })).toContain("status 'blocked', stop reason 'refusal'");
});

test('permission requests go to the approver, and are rejected without one', async () => {
  const approver = vi.fn(() => ({ kind: 'allow_once' as const }));
  const allowed = await coder({ approver }).runTask('permission', { sessionId: 'p' });
  expect(approver).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'fake', toolCall: expect.objectContaining({ title: 'Write file' }) }), expect.any(AbortSignal));
  expect(allowed.summary).toContain('"optionId":"yes"');
  const rejected = await coder().runTask('permission', { sessionId: 'p' });
  expect(rejected.summary).toContain('"optionId":"no"');
});

test('the lead\'s abort cancels the agent\'s turn, and the session stays usable', async () => {
  const subagent = coder();
  const controller = new AbortController();
  const running = subagent.runTask('wait', { sessionId: 'w', signal: controller.signal });
  setTimeout(() => controller.abort(new Error('lead cancelled')), 200);
  await expect(running).rejects.toThrow('lead cancelled');
  expect(await subagent.runTask('recall', { sessionId: 'w' })).toMatchObject({ status: 'completed', continued: true });
});

test('an agent that dies mid-task fails the task with a coded error, and the next task starts a fresh agent', async () => {
  const subagent = coder();
  await subagent.runTask('remember:x', { sessionId: 'd' });
  await expect(subagent.runTask('exit-mid-prompt', { sessionId: 'd' })).rejects.toMatchObject({ code: 'LOUSHO_REMOTE_REQUEST_FAILED' });
  expect(await subagent.runTask('recall', { sessionId: 'd' })).toMatchObject({ summary: 'recalled:nothing', continued: false });
});

test('a lead with deny rules does not delegate to it, and a relative cwd is refused', async () => {
  const task = { name: 'task', args: { agent: 'coder', prompt: 'edit:x', description: 'edit' } };
  const model = mockModel([{ toolCalls: [task] }, 'Ok.']);
  const lead = createAgent({ provider: model, subagents: { coder: coder() }, permissions: [deny('shell')] });
  try {
    await lead.send('go');
    expect(JSON.stringify(model.calls[1].messages.map((message) => message.content))).toContain('cannot be held to them');
  } finally {
    await lead.close();
  }
  expect(() => acpSubagent({ agent: definition(), description: 'x', cwd: 'relative' })).toThrow(/absolute/);
});
