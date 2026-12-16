import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { createAgent } from '../createAgent';
import type { SessionHistoryStore } from '../session/sessionHistory';
import { fileStore } from '../storage/fileStore';
import { mockModel } from '../testing';
import { defineTool } from '../tools';
import { connectAcp, sessionUpdates, takeSchemaProblems, type AcpFrame } from './__fixtures__/acpFrames';

let dirs: string[] = [];
let root: string;
let other: string;
let data: string;
beforeEach(async () => {
  dirs = [await mkdtemp(join(tmpdir(), 'lousho-acp-root-')), await mkdtemp(join(tmpdir(), 'lousho-acp-other-')), await mkdtemp(join(tmpdir(), 'lousho-acp-data-'))];
  [root, other, data] = await Promise.all(dirs.map((dir) => realpath(dir)));
});
afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  expect(takeSchemaProblems()).toEqual([]);
});

const prompt = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: 'text', text }] });
const lookup = defineTool({
  name: 'lookup',
  description: 'Looks a word up',
  input: z.object({ word: z.string() }),
  execute: async ({ word }) => `${word} means hello`,
});
const gated = defineTool({
  name: 'write_note',
  description: 'Writes a note',
  input: z.object({ note: z.string() }),
  needsApproval: true,
  execute: async () => 'Written',
});
const sharedAgent = (turns: Parameters<typeof mockModel>[0]) => {
  const provider = mockModel(turns);
  const agent = createAgent({ provider, tools: [lookup, gated], store: fileStore(data), projectInstructions: { cwd: root } });
  return { provider, agent };
};
const sessionsStore = (): SessionHistoryStore => fileStore(data).sessions as SessionHistoryStore;
const idOf = (frame: AcpFrame) => String(frame.result?.sessionId);

test('with a history store, initialize advertises load, resume, list, delete and close; without one only close', async () => {
  const durable = sharedAgent([]);
  const plain = createAgent({ provider: mockModel([]) });
  const a = connectAcp(durable.agent);
  const b = connectAcp(plain);
  try {
    expect((await a.call('initialize', { protocolVersion: 1 })).result?.agentCapabilities).toMatchObject({
      loadSession: true,
      sessionCapabilities: { close: {}, list: {}, resume: {}, delete: {} },
    });
    expect((await b.call('initialize', { protocolVersion: 1 })).result?.agentCapabilities).toMatchObject({ loadSession: false, sessionCapabilities: { close: {} } });
    expect((await a.call('session/list', { cwd: other })).result).toEqual({ sessions: [] });
    for (const method of ['session/load', 'session/resume', 'session/list', 'session/delete']) {
      expect((await b.call(method, { sessionId: 'x', cwd: process.cwd(), mcpServers: [] })).error).toMatchObject({ code: -32601 });
    }
  } finally {
    await a.end();
    await b.end();
    await durable.agent.close();
    await plain.close();
  }
});

test('SES-04 a session recorded by one connection is listed, then loaded with its history replayed in order by another', async () => {
  const first = sharedAgent([
    { toolCalls: [{ id: 'call-1', name: 'lookup', args: { word: 'hola' } }] },
    'It means hello.',
  ]);
  const a = connectAcp(first.agent);
  let sessionId: string;
  try {
    sessionId = idOf(await a.call('session/new', { cwd: root, mcpServers: [] }));
    expect((await a.call('session/prompt', prompt(sessionId, 'What does hola mean?\nBe brief.'))).result).toEqual({ stopReason: 'end_turn' });
    expect((await a.call('session/close', { sessionId })).result).toEqual({});
    expect((await a.call('session/prompt', prompt(sessionId, 'again'))).error).toMatchObject({ code: -32602 });
  } finally {
    await a.end();
    await first.agent.close();
  }
  expect(await sessionsStore().loadMetadata(sessionId)).toMatchObject({ cwd: root, status: 'closed', title: 'What does hola mean?', history: 'complete' });

  const second = sharedAgent(['Still hello.']);
  const b = connectAcp(second.agent);
  try {
    const listed = await b.call('session/list', {});
    expect(listed.result).toEqual({ sessions: [{ sessionId, cwd: root, title: 'What does hola mean?', updatedAt: expect.any(String) }] });
    const before = b.received.length;
    const loaded = await b.call('session/load', { sessionId, cwd: root, mcpServers: [] });
    expect(loaded.result).toEqual(expect.objectContaining({ modes: expect.objectContaining({ currentModeId: 'default' }) }));
    const replay = b.received.slice(before);
    // Every replayed update comes before the response.
    expect(replay.at(-1)?.result).toEqual(loaded.result);
    const updates = sessionUpdates(replay, sessionId);
    expect(updates.map((update) => update.sessionUpdate)).toEqual(['user_message_chunk', 'tool_call', 'agent_message_chunk']);
    expect(updates[0]).toMatchObject({ content: { type: 'text', text: 'What does hola mean?\nBe brief.' } });
    expect(updates[1]).toMatchObject({ toolCallId: 'call-1', title: 'lookup', status: 'completed', rawInput: { word: 'hola' }, rawOutput: 'hola means hello' });
    expect(updates[2]).toMatchObject({ content: { text: 'It means hello.' } });
    const turns = new Set(replay.filter((frame) => frame.method === 'session/update').map((frame) => frame.params?._meta?.['lousho.com/turnId']));
    expect(turns.size).toBe(1);
    expect([...turns][0]).toEqual(expect.any(String));
    expect(replay.some((frame) => frame.method === 'session/request_permission')).toBe(false);

    // The loaded session keeps its model context: the next prompt sees the earlier exchange.
    expect((await b.call('session/prompt', prompt(sessionId, 'And in French?'))).result).toEqual({ stopReason: 'end_turn' });
    expect(JSON.stringify(second.provider.calls[0]!.messages)).toContain('What does hola mean?');
    expect((await b.call('session/load', { sessionId, cwd: root, mcpServers: [] })).error).toMatchObject({ code: -32602 });
  } finally {
    await b.end();
    await second.agent.close();
  }
  expect(await sessionsStore().loadMetadata(sessionId)).toMatchObject({ status: 'closed' });
});

test('SES-05 session/resume reattaches without replaying history', async () => {
  const first = sharedAgent(['Noted.']);
  const a = connectAcp(first.agent);
  const sessionId = idOf(await a.call('session/new', { cwd: root, mcpServers: [] }));
  await a.call('session/prompt', prompt(sessionId, 'Remember the word kiwi.'));
  await a.end();
  await first.agent.close();

  const second = sharedAgent(['kiwi']);
  const b = connectAcp(second.agent);
  try {
    const before = b.received.length;
    expect((await b.call('session/resume', { sessionId, cwd: root })).result).toEqual(expect.objectContaining({ modes: expect.objectContaining({ currentModeId: 'default' }) }));
    expect(sessionUpdates(b.received.slice(before), sessionId)).toEqual([]);
    expect((await b.call('session/prompt', prompt(sessionId, 'Which word?'))).result).toEqual({ stopReason: 'end_turn' });
    expect(JSON.stringify(second.provider.calls[0]!.messages)).toContain('Remember the word kiwi.');
    expect((await b.call('session/resume', { sessionId: 'acp-never-recorded', cwd: root })).error).toMatchObject({ code: -32002, data: { sessionId: 'acp-never-recorded' } });
    expect((await b.call('session/resume', { sessionId: '../escape', cwd: root })).error).toMatchObject({ code: -32002 });
  } finally {
    await b.end();
    await second.agent.close();
  }
});

test('session/delete refuses an open session, removes a closed one, and close and delete of unknown sessions are -32002', async () => {
  const { agent } = sharedAgent(['ok']);
  const client = connectAcp(agent);
  try {
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    await client.call('session/prompt', prompt(sessionId, 'hi'));
    expect((await client.call('session/delete', { sessionId })).error).toMatchObject({ code: -32602 });
    await client.call('session/close', { sessionId });
    expect((await client.call('session/close', { sessionId })).error).toMatchObject({ code: -32002, data: { sessionId } });
    expect((await client.call('session/delete', { sessionId })).result).toEqual({});
    expect(await sessionsStore().loadMetadata(sessionId)).toBeUndefined();
    expect(await sessionsStore().load(sessionId)).toBeUndefined();
    expect((await client.call('session/list', {})).result).toEqual({ sessions: [] });
    expect((await client.call('session/load', { sessionId, cwd: root, mcpServers: [] })).error).toMatchObject({ code: -32002 });
    expect((await client.call('session/delete', { sessionId })).error).toMatchObject({ code: -32002 });
  } finally {
    await client.end();
    await agent.close();
  }
});

test('SES-06 factory mode lists and opens only unowned sessions in the cwd they were opened in', async () => {
  const store = fileStore(data);
  const factory = { factory: () => createAgent({ provider: mockModel(['a', 'b', 'c']) }) };
  const client = connectAcp(factory, { store });
  try {
    const inRoot = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    const inOther = idOf(await client.call('session/new', { cwd: other, mcpServers: [] }));
    await client.call('session/close', { sessionId: inRoot });
    await client.call('session/close', { sessionId: inOther });
    await (store.sessions as SessionHistoryStore).saveMetadata('owned-session', { cwd: root, owner: 'user-1' });

    const all = (await client.call('session/list', {})).result?.sessions as Array<{ sessionId: string }>;
    expect(all.map((info) => info.sessionId).sort()).toEqual([inRoot, inOther].sort());
    expect((await client.call('session/list', { cwd: other })).result).toMatchObject({ sessions: [{ sessionId: inOther, cwd: other }] });
    expect((await client.call('session/list', { cwd: 'relative' })).error).toMatchObject({ code: -32602 });
    expect((await client.call('session/list', { cursor: 'not-a-cursor' })).error).toMatchObject({ code: -32602 });

    expect((await client.call('session/load', { sessionId: inRoot, cwd: other, mcpServers: [] })).error).toMatchObject({ code: -32602 });
    expect((await client.call('session/load', { sessionId: 'owned-session', cwd: root, mcpServers: [] })).error).toMatchObject({ code: -32002 });
    expect((await client.call('session/delete', { sessionId: 'owned-session' })).error).toMatchObject({ code: -32002 });
    await (store.sessions as SessionHistoryStore).saveMetadata('sdk-session', {});
    expect((await client.call('session/delete', { sessionId: 'sdk-session' })).error).toMatchObject({ code: -32002 });
    expect(await (store.sessions as SessionHistoryStore).loadMetadata('owned-session')).toMatchObject({ owner: 'user-1' });
    expect((await client.call('session/load', { sessionId: inRoot, cwd: root, mcpServers: [] })).result).toEqual(expect.objectContaining({ modes: expect.objectContaining({ currentModeId: 'default' }) }));
  } finally {
    await client.end();
  }
});

test('SES-02 session/close cancels a turn waiting for approval, settles the request and releases the session', async () => {
  const closes = vi.fn();
  const factory = {
    factory: () => {
      const agent = createAgent({ provider: mockModel([{ toolCalls: [{ id: 'call-n', name: 'write_note', args: { note: 'x' } }] }, 'unused']), tools: [gated] });
      const close = agent.close;
      agent.close = async () => {
        closes();
        await close();
      };
      return agent;
    },
  };
  const client = connectAcp(factory);
  try {
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    const asked = new Promise<AcpFrame>((resolve) => client.onRequest(resolve));
    const running = client.call('session/prompt', prompt(sessionId, 'write it'));
    await asked;
    const closed = await client.call('session/close', { sessionId });
    expect(closed.result).toEqual({});
    expect((await running).result).toEqual({ stopReason: 'cancelled' });
    const order = client.received.filter((frame) => frame.id !== undefined && !frame.method).map((frame) => frame.result ?? frame.error);
    expect(order.slice(-2)).toEqual([{ stopReason: 'cancelled' }, {}]);
    expect(closes).toHaveBeenCalledTimes(1);
    expect(sessionUpdates(client.received, sessionId).filter((update) => update.toolCallId === 'call-n').at(-1)).toMatchObject({ status: 'failed' });
  } finally {
    await client.end();
  }
  expect(closes).toHaveBeenCalledTimes(1);
});

test('a turn whose history cannot be written fails instead of reporting success', async () => {
  const store = fileStore(data);
  const sessions = store.sessions as SessionHistoryStore;
  const client = connectAcp({ factory: () => createAgent({ provider: mockModel(['done']) }) }, { store });
  try {
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    vi.spyOn(sessions, 'appendEvents').mockRejectedValue(new Error('disk full'));
    const reply = await client.call('session/prompt', prompt(sessionId, 'hi'));
    expect(reply.error).toMatchObject({ code: -32603, message: expect.stringContaining('disk full') });
    expect((await client.call('session/close', { sessionId })).result).toEqual({});
  } finally {
    await client.end();
  }
});
