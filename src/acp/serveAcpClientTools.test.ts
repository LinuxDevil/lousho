import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createAgent } from '../createAgent';
import { mockModel } from '../testing';
import { NodeWorkspace } from '../tools/workspace/NodeWorkspace';
import type { AgentSessionContext } from './sessionContext';
import { createAcpFsTools, createAcpTerminalTools } from './acpClientTools';
import { connectAcp, sessionUpdates, takeSchemaProblems, type AcpFrame } from './__fixtures__/acpFrames';

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'lousho-acp-tools-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  expect(takeSchemaProblems()).toEqual([]);
});

type Turns = Parameters<typeof mockModel>[0];
const prompt = (sessionId: string, text: string) => ({ sessionId, prompt: [{ type: 'text', text }] });
const idOf = (frame: AcpFrame) => String(frame.result?.sessionId);
const capabilities = (fs: { readTextFile?: boolean; writeTextFile?: boolean }, terminal = false) => ({ protocolVersion: 1, clientCapabilities: { fs, terminal } });

/** A factory agent whose file and shell tools go through the editor; `contexts` collects each session's context. */
function editorAgent(turns: Turns, contexts: AgentSessionContext[] = []) {
  return {
    factory: (context: AgentSessionContext) => {
      contexts.push(context);
      const local = new NodeWorkspace({ root: context.workspace.cwd });
      return createAgent({
        provider: mockModel(turns),
        tools: [...createAcpFsTools(context.client, local), ...createAcpTerminalTools(context.client, { needsApproval: false })],
      });
    },
  };
}

const toolResult = (frames: AcpFrame[], sessionId: string, toolCallId: string) =>
  sessionUpdates(frames, sessionId).filter((update) => update.toolCallId === toolCallId).at(-1);

test('read_file and write_file go through the editor when it advertises fs, so unsaved changes are seen and kept', async () => {
  await writeFile(join(root, 'notes.txt'), 'on disk\n');
  const client = connectAcp(editorAgent([
    { toolCalls: [{ id: 'read', name: 'read_file', args: { path: 'notes.txt' } }] },
    { toolCalls: [{ id: 'write', name: 'write_file', args: { path: 'out/new.txt', content: 'hello' } }] },
    'done',
  ]));
  const requests: AcpFrame[] = [];
  client.onRequest((request) => {
    requests.push(request);
    if (request.method === 'fs/read_text_file') client.send({ id: request.id, result: { content: 'unsaved buffer\n' } });
    else if (request.method === 'fs/write_text_file') client.send({ id: request.id, result: {} });
  });
  try {
    await client.call('initialize', capabilities({ readTextFile: true, writeTextFile: true }));
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    expect((await client.call('session/prompt', prompt(sessionId, 'go'))).result).toEqual({ stopReason: 'end_turn' });
    expect(requests.map((request) => [request.method, request.params])).toEqual([
      ['fs/read_text_file', { sessionId, path: join(root, 'notes.txt') }],
      ['fs/write_text_file', { sessionId, path: join(root, 'out', 'new.txt'), content: 'hello' }],
    ]);
    expect(JSON.stringify(toolResult(client.received, sessionId, 'read'))).toContain('unsaved buffer');
    expect(toolResult(client.received, sessionId, 'write')).toMatchObject({ status: 'completed' });
    // The editor owns the write; the server only made the missing parent directory.
    await expect(readFile(join(root, 'out', 'new.txt'), 'utf8')).rejects.toThrow();
  } finally {
    await client.end();
  }
});

test('without fs in clientCapabilities the tools use the local workspace and nothing is sent to the editor', async () => {
  await writeFile(join(root, 'notes.txt'), 'on disk\n');
  const contexts: AgentSessionContext[] = [];
  const client = connectAcp(editorAgent([{ toolCalls: [{ id: 'read', name: 'read_file', args: { path: 'notes.txt' } }] }, 'done'], contexts));
  const requests: AcpFrame[] = [];
  client.onRequest((request) => requests.push(request));
  try {
    await client.call('initialize', capabilities({}));
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    expect((await client.call('session/prompt', prompt(sessionId, 'go'))).result).toEqual({ stopReason: 'end_turn' });
    expect(requests).toEqual([]);
    expect(JSON.stringify(toolResult(client.received, sessionId, 'read'))).toContain('on disk');
    const [context] = contexts;
    expect(context.client.capabilities).toEqual({ readTextFile: false, writeTextFile: false, terminal: false });
    expect(createAcpTerminalTools(context.client)).toEqual([]);
    await expect(context.client.request('fs/read_text_file', { path: join(root, 'notes.txt') })).rejects.toThrow(/did not advertise/);
    await expect(context.client.request('session/request_permission', {})).rejects.toThrow(/not a client method/);
  } finally {
    await client.end();
  }
});

test('an editor error on a read becomes a tool error the model can read, and a path outside the workspace is never sent', async () => {
  const client = connectAcp(editorAgent([
    { toolCalls: [{ id: 'missing', name: 'read_file', args: { path: 'gone.txt' } }, { id: 'escape', name: 'read_file', args: { path: '../secret' } }] },
    'done',
  ]));
  const requests: AcpFrame[] = [];
  client.onRequest((request) => {
    requests.push(request);
    client.send({ id: request.id, error: { code: -32002, message: 'Resource not found' } });
  });
  try {
    await client.call('initialize', capabilities({ readTextFile: true }));
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    expect((await client.call('session/prompt', prompt(sessionId, 'go'))).result).toEqual({ stopReason: 'end_turn' });
    expect(requests.map((request) => request.params?.path)).toEqual([join(root, 'gone.txt')]);
    expect(toolResult(client.received, sessionId, 'missing')).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(toolResult(client.received, sessionId, 'missing'))).toContain('Resource not found');
    expect(toolResult(client.received, sessionId, 'escape')).toMatchObject({ status: 'failed' });
  } finally {
    await client.end();
  }
});

test('shell commands run in an editor terminal that is waited on, read and released', async () => {
  const client = connectAcp(editorAgent([{ toolCalls: [{ id: 'sh', name: 'shell', args: { command: 'npm test' } }] }, 'done']));
  const methods: string[] = [];
  let created: AcpFrame['params'];
  client.onRequest((request) => {
    methods.push(String(request.method));
    const reply = (result: object) => client.send({ id: request.id, result });
    if (request.method === 'terminal/create') {
      created = request.params;
      reply({ terminalId: 'term-1' });
    } else if (request.method === 'terminal/wait_for_exit') reply({ exitCode: 3 });
    else if (request.method === 'terminal/output') reply({ output: '1 failing\n', truncated: false, exitStatus: { exitCode: 3 } });
    else reply({});
  });
  try {
    await client.call('initialize', capabilities({}, true));
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    expect((await client.call('session/prompt', prompt(sessionId, 'test'))).result).toEqual({ stopReason: 'end_turn' });
    expect(created).toMatchObject({ sessionId, command: '/bin/sh', args: ['-c', 'npm test'], cwd: root, outputByteLimit: 1_000_000 });
    expect(methods).toEqual(['terminal/create', 'terminal/wait_for_exit', 'terminal/output', 'terminal/release']);
    const result = JSON.stringify(toolResult(client.received, sessionId, 'sh'));
    expect(result).toContain('1 failing');
    expect(result).toContain('3');
  } finally {
    await client.end();
  }
});

test('REM-03 cancelling a turn kills and releases the editor terminal its command runs in', async () => {
  const client = connectAcp(editorAgent([{ toolCalls: [{ id: 'sh', name: 'shell', args: { command: 'sleep 100' } }] }, 'unused']));
  const methods: string[] = [];
  let waiting!: () => void;
  const waited = new Promise<void>((resolve) => (waiting = resolve));
  client.onRequest((request) => {
    methods.push(String(request.method));
    const reply = (result: object) => client.send({ id: request.id, result });
    if (request.method === 'terminal/create') reply({ terminalId: 'term-9' });
    else if (request.method === 'terminal/wait_for_exit') waiting(); // never answered: the command keeps running
    else if (request.method === 'terminal/output') reply({ output: 'partial', truncated: false });
    else reply({});
  });
  try {
    await client.call('initialize', capabilities({}, true));
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    const running = client.call('session/prompt', prompt(sessionId, 'wait'));
    await waited;
    client.send({ method: 'session/cancel', params: { sessionId } });
    expect((await running).result).toEqual({ stopReason: 'cancelled' });
    expect(methods).toEqual(['terminal/create', 'terminal/wait_for_exit', 'terminal/kill', 'terminal/output', 'terminal/release']);
    const killed = client.received.filter((frame) => frame.method === 'terminal/kill' || frame.method === 'terminal/release');
    expect(killed.every((frame) => frame.params?.terminalId === 'term-9' && frame.params?.sessionId === sessionId)).toBe(true);
  } finally {
    await client.end();
  }
});

test('a command that outlives its timeout is killed in the editor and reported as timed out', async () => {
  const client = connectAcp(editorAgent([{ toolCalls: [{ id: 'sh', name: 'shell', args: { command: 'sleep 100', timeout_ms: 30 } }] }, 'done']));
  const methods: string[] = [];
  client.onRequest((request) => {
    methods.push(String(request.method));
    const reply = (result: object) => client.send({ id: request.id, result });
    if (request.method === 'terminal/create') reply({ terminalId: 'term-t' });
    else if (request.method === 'terminal/wait_for_exit') return; // never exits on its own
    else if (request.method === 'terminal/output') reply({ output: 'still going', truncated: true });
    else reply({});
  });
  try {
    await client.call('initialize', capabilities({}, true));
    const sessionId = idOf(await client.call('session/new', { cwd: root, mcpServers: [] }));
    expect((await client.call('session/prompt', prompt(sessionId, 'wait'))).result).toEqual({ stopReason: 'end_turn' });
    expect(methods).toEqual(['terminal/create', 'terminal/wait_for_exit', 'terminal/kill', 'terminal/output', 'terminal/release']);
    const result = JSON.stringify(toolResult(client.received, sessionId, 'sh'));
    expect(result).toMatch(/timed out|timeout/i);
    expect(result).toContain('kept only the end of the output');
  } finally {
    await client.end();
  }
});
