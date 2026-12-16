import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { z } from 'zod';
import { createAgent } from '../createAgent';
import type { SessionHistoryStore } from '../session/sessionHistory';
import { fileStore } from '../storage/fileStore';
import { mockModel } from '../testing';
import { defineTool } from '../tools';
import { connectAcp, sessionUpdates, takeSchemaProblems, type AcpFrame } from './__fixtures__/acpFrames';

let dirs: string[] = [];
let root: string;
let data: string;
beforeEach(async () => {
  dirs = [await mkdtemp(join(tmpdir(), 'lousho-acp-root-')), await mkdtemp(join(tmpdir(), 'lousho-acp-data-'))];
  [root, data] = await Promise.all(dirs.map((dir) => realpath(dir)));
});
afterEach(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  expect(takeSchemaProblems()).toEqual([]);
});

const prompt = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: 'text', text }] });
const gated = defineTool({
  name: 'write_note',
  description: 'Writes a note',
  input: z.object({ note: z.string() }),
  needsApproval: true,
  execute: async () => 'Written',
});
const idOf = (frame: AcpFrame) => String(frame.result?.sessionId);
const valuesOf = (frame: AcpFrame) => {
  const [option] = (frame.result?.configOptions ?? []) as Array<{ currentValue: string; options: Array<{ value: string }> }>;
  return { current: option?.currentValue, options: option?.options.map(({ value }) => value) };
};

test('session/new offers the agent\'s own permission mode and every stricter one, as a config option and as legacy modes', async () => {
  const plain = connectAcp(createAgent({ provider: mockModel([]) }));
  const wide = connectAcp(createAgent({ provider: mockModel([]), permissionMode: 'acceptEdits' }));
  try {
    const created = await plain.call('session/new');
    expect(created.result).toMatchObject({
      configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'default' }],
      modes: { currentModeId: 'default' },
    });
    expect(valuesOf(created).options).toEqual(['default', 'dontAsk', 'plan']);
    expect((created.result?.modes as { availableModes: Array<{ id: string }> }).availableModes.map(({ id }) => id)).toEqual(['default', 'dontAsk', 'plan']);
    expect(valuesOf(await wide.call('session/new'))).toEqual({ current: 'acceptEdits', options: ['acceptEdits', 'default', 'dontAsk', 'plan'] });
  } finally {
    await plain.end();
    await wide.end();
  }
});

test('session/set_config_option and session/set_mode switch the mode, but never wider than the agent\'s own', async () => {
  const client = connectAcp(createAgent({ provider: mockModel([]) }));
  try {
    const sessionId = idOf(await client.call('session/new'));
    const set = await client.call('session/set_config_option', { sessionId, configId: 'mode', value: 'plan' });
    expect(valuesOf(set)).toEqual({ current: 'plan', options: ['default', 'dontAsk', 'plan'] });
    expect((await client.call('session/set_mode', { sessionId, modeId: 'dontAsk' })).result).toEqual({});
    expect(valuesOf(await client.call('session/set_config_option', { sessionId, configId: 'mode', value: 'dontAsk' })).current).toBe('dontAsk');
    for (const params of [
      { sessionId, configId: 'mode', value: 'bypassPermissions' },
      { sessionId, configId: 'mode', value: 'acceptEdits' },
      { sessionId, configId: 'model', value: 'other' },
      { sessionId, configId: 'mode', type: 'boolean', value: true },
      { sessionId: 'missing', configId: 'mode', value: 'plan' },
    ]) {
      expect((await client.call('session/set_config_option', params)).error).toMatchObject({ code: -32602 });
    }
    expect((await client.call('session/set_mode', { sessionId, modeId: 'bypassPermissions' })).error).toMatchObject({ code: -32602 });
    expect((await client.call('session/set_mode', { sessionId: 'missing', modeId: 'plan' })).error).toMatchObject({ code: -32602 });
    expect(valuesOf(await client.call('session/set_config_option', { sessionId, configId: 'mode', value: 'dontAsk' })).current).toBe('dontAsk');
  } finally {
    await client.end();
  }
});

test('ACP-06 a mode switched during a turn applies from its next tool call without losing the turn', async () => {
  const client = connectAcp(createAgent({
    provider: mockModel([
      { toolCalls: [{ id: 'call-1', name: 'write_note', args: { note: 'one' } }] },
      { toolCalls: [{ id: 'call-2', name: 'write_note', args: { note: 'two' } }] },
      'finished',
    ]),
    tools: [gated],
  }));
  try {
    const sessionId = idOf(await client.call('session/new'));
    const asked = new Promise<AcpFrame>((resolve) => client.onRequest(resolve));
    const running = client.call('session/prompt', prompt(sessionId, 'write two notes'));
    const request = await asked;
    // While the first call waits for approval, the user tightens the session to "don't ask".
    expect(valuesOf(await client.call('session/set_config_option', { sessionId, configId: 'mode', value: 'dontAsk' })).current).toBe('dontAsk');
    client.choose(request, 'allow');
    expect((await running).result).toEqual({ stopReason: 'end_turn' });
    const asks = client.received.filter((frame) => frame.method === 'session/request_permission');
    expect(asks).toHaveLength(1);
    const updates = sessionUpdates(client.received, sessionId);
    expect(updates.filter((update) => update.toolCallId === 'call-1').at(-1)).toMatchObject({ status: 'completed' });
    expect(updates.filter((update) => update.toolCallId === 'call-2').at(-1)).toMatchObject({ status: 'failed' });
  } finally {
    await client.end();
  }
});

test('a kept session comes back in its mode, capped at what the agent allows when it is reopened', async () => {
  const store = fileStore(data);
  const sessions = store.sessions as SessionHistoryStore;
  const first = connectAcp({ factory: () => createAgent({ provider: mockModel(['ok']) }) }, { store });
  let sessionId: string;
  try {
    sessionId = idOf(await first.call('session/new', { cwd: root, mcpServers: [] }));
    await first.call('session/set_config_option', { sessionId, configId: 'mode', value: 'plan' });
    expect((await first.call('session/prompt', prompt(sessionId, 'hi'))).result).toEqual({ stopReason: 'end_turn' });
    expect((await first.call('session/close', { sessionId })).result).toEqual({});
  } finally {
    await first.end();
  }
  expect(await sessions.loadMetadata(sessionId)).toMatchObject({ mode: 'plan' });
  const second = connectAcp({ factory: () => createAgent({ provider: mockModel([]) }) }, { store });
  try {
    expect((await second.call('session/resume', { sessionId, cwd: root })).result).toMatchObject({ modes: { currentModeId: 'plan' } });
    expect((await second.call('session/close', { sessionId })).result).toEqual({});
  } finally {
    await second.end();
  }
  // A mode wider than the agent allows now (here, stored by an agent that ran in acceptEdits) comes back as the agent's own.
  await sessions.saveMetadata(sessionId, { mode: 'acceptEdits' });
  const third = connectAcp({ factory: () => createAgent({ provider: mockModel([]) }) }, { store });
  try {
    const resumed = await third.call('session/resume', { sessionId, cwd: root });
    expect(valuesOf(resumed)).toEqual({ current: 'default', options: ['default', 'dontAsk', 'plan'] });
  } finally {
    await third.end();
  }
  expect(await sessions.loadMetadata(sessionId)).toMatchObject({ mode: 'default' });
});
