import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { mockModel } from '../testing';
import { runAcp } from './acp';

interface Message {
  id?: number | string;
  method?: string;
  params: {
    sessionId: string;
    update: { sessionUpdate: string; status?: string; content: { text: string } };
    toolCall: { rawInput: { note: string } };
  };
  result: { sessionId: string; stopReason?: string };
  error?: unknown;
}

const fixture = join(__dirname, '__fixtures__', 'dev-module', 'config.ts');

let roots: string[] = [];
beforeEach(async () => {
  roots = [await mkdtemp(join(tmpdir(), 'lousho-cli-acp-a-')), await mkdtemp(join(tmpdir(), 'lousho-cli-acp-b-'))];
  await writeFile(join(roots[0], 'only-in-a.txt'), 'a');
  await writeFile(join(roots[1], 'only-in-b.txt'), 'b');
});
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test('lousho acp builds a coding agent per session rooted at that session cwd', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const provider = mockModel([
    { toolCalls: [{ name: 'list_dir', args: {} }] },
    'Listed.',
    { toolCalls: [{ name: 'list_dir', args: {} }] },
    'Listed.',
  ]);
  const messages: Message[] = [];
  const replies = new Map<number | string, (message: Message) => void>();
  let buffered = '';
  stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line) as Message;
      messages.push(message);
      if (message.id !== undefined && !message.method) replies.get(message.id)?.(message);
    }
  });
  let next = 1;
  const call = (method: string, params: object) => new Promise<Message>((resolve) => {
    const id = next++;
    replies.set(id, resolve);
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const chdir = vi.spyOn(process, 'chdir');
  try {
    const exit = runAcp([fixture, '--coding'], { stdin, stdout, stderr, overrides: { provider } });
    const first = (await call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId;
    const second = (await call('session/new', { cwd: roots[1], mcpServers: [] })).result.sessionId;
    const relative = await call('session/new', { cwd: 'relative/dir', mcpServers: [] });
    expect(relative.error).toMatchObject({ code: -32602 });
    for (const sessionId of [first, second]) {
      expect((await call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'list' }] })).result).toEqual({ stopReason: 'end_turn' });
    }
    stdin.end();
    expect(await exit).toBe(0);
    const listed = (sessionId: string) => JSON.stringify(messages.filter((m) =>
      m.method === 'session/update' && m.params.sessionId === sessionId && m.params.update.status === 'completed'));
    expect(listed(first)).toContain('only-in-a.txt');
    expect(listed(first)).not.toContain('only-in-b.txt');
    expect(listed(second)).toContain('only-in-b.txt');
    expect(listed(second)).not.toContain('only-in-a.txt');
    expect(chdir).not.toHaveBeenCalled();
  } finally {
    chdir.mockRestore();
    stdin.end();
  }
});

function acpClient(args: string[], provider: ReturnType<typeof mockModel>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const messages: Message[] = [];
  const replies = new Map<number | string, (message: Message) => void>();
  let buffered = '';
  const write = (message: object) => stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line) as Message;
      messages.push(message);
      if (message.method === 'session/request_permission') write({ id: message.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
      else if (message.id !== undefined && !message.method) replies.get(message.id)?.(message);
    }
  });
  let next = 1;
  const exit = runAcp(args, { stdin, stdout, stderr, overrides: { provider } });
  return {
    messages,
    exit,
    end: () => stdin.end(),
    call: (method: string, params: object) => new Promise<Message>((resolve) => {
      const id = next++;
      replies.set(id, resolve);
      write({ id, method, params });
    }),
  };
}

const mcpFixture = join(__dirname, '..', 'acp', '__fixtures__', 'mcpServer.cjs');
const mcpServer = (secret: string) => ({ name: 'creds', command: process.execPath, args: [mcpFixture], env: [{ name: 'SECRET', value: secret }] });

test('S6-b lousho acp --coding --mcp-stdio gives each session only its own MCP tools', async () => {
  const provider = mockModel([
    { toolCalls: [{ name: 'acp_creds__whoami', args: {} }] },
    'Done.',
    { toolCalls: [{ name: 'acp_creds__whoami', args: {} }] },
    'Done.',
  ]);
  const client = acpClient([fixture, '--coding', '--mcp-stdio'], provider);
  try {
    const initialize = await client.call('initialize', { protocolVersion: 1 });
    expect(initialize.result).toMatchObject({ agentCapabilities: { mcpCapabilities: { http: true, sse: false } } });
    const first = (await client.call('session/new', { cwd: roots[0], mcpServers: [mcpServer('alpha-key')] })).result.sessionId;
    const second = (await client.call('session/new', { cwd: roots[1], mcpServers: [mcpServer('bravo-key')] })).result.sessionId;
    for (const sessionId of [first, second]) {
      expect((await client.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'who?' }] })).result).toEqual({ stopReason: 'end_turn' });
    }
    client.end();
    expect(await client.exit).toBe(0);
    const completed = (sessionId: string) => JSON.stringify(client.messages.filter((m) =>
      m.method === 'session/update' && m.params.sessionId === sessionId && m.params.update.status === 'completed'));
    expect(completed(first)).toContain('alpha-key');
    expect(completed(first)).not.toContain('bravo-key');
    expect(completed(second)).toContain('bravo-key');
    expect(completed(second)).not.toContain('alpha-key');
  } finally {
    client.end();
  }
});

test('MCP-02 lousho acp --coding refuses client stdio MCP servers unless --mcp-stdio is given', async () => {
  const client = acpClient([fixture, '--coding'], mockModel([]));
  try {
    const denied = await client.call('session/new', { cwd: roots[0], mcpServers: [mcpServer('alpha-key')] });
    expect(denied.error).toMatchObject({ code: -32603, data: { code: 'LOUSHO_ACP_MCP_DENIED' } });
  } finally {
    client.end();
    expect(await client.exit).toBe(0);
  }
  await expect(runAcp([fixture, '--mcp-stdio'], { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })).resolves.not.toBe(0);
});

function acpProcess(args: string[], provider: ReturnType<typeof mockModel>) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const messages: Message[] = [];
  const replies = new Map<number | string, (message: Message) => void>();
  let buffered = '';
  stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line) as Message;
      messages.push(message);
      if (message.id !== undefined && !message.method) replies.get(message.id)?.(message);
    }
  });
  let next = 1;
  const exit = runAcp(args, { stdin, stdout, stderr, overrides: { provider } });
  return {
    messages,
    exit,
    end: () => stdin.end(),
    call: (method: string, params: object) => new Promise<Message>((resolve) => {
      const id = next++;
      replies.set(id, resolve);
      stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }),
  };
}

test('lousho acp --sessions keeps coding sessions across restarts: listed, loaded with replay, then deleted', async () => {
  const sessions = join(roots[1], 'sessions');
  const first = acpProcess([fixture, '--coding', '--sessions', sessions], mockModel(['First answer.']));
  const init = await first.call('initialize', { protocolVersion: 1 });
  expect(init.result).toMatchObject({ agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, list: {}, resume: {}, delete: {} } } });
  const sessionId = (await first.call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId;
  expect((await first.call('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Say something.' }] })).result).toEqual({ stopReason: 'end_turn' });
  first.end();
  expect(await first.exit).toBe(0);

  const second = acpProcess([fixture, '--coding', '--sessions', sessions], mockModel(['unused']));
  expect((await second.call('session/list', { cwd: roots[0] })).result).toMatchObject({ sessions: [{ sessionId, cwd: roots[0], title: 'Say something.' }] });
  expect((await second.call('session/load', { sessionId, cwd: roots[0], mcpServers: [] })).result).toHaveProperty('configOptions');
  const replayed = second.messages.filter((m) => m.method === 'session/update' && m.params.sessionId === sessionId).map((m) => m.params.update);
  expect(replayed).toMatchObject([
    { sessionUpdate: 'user_message_chunk', content: { text: 'Say something.' } },
    { sessionUpdate: 'agent_message_chunk', content: { text: 'First answer.' } },
  ]);
  expect((await second.call('session/close', { sessionId })).result).toEqual({});
  expect((await second.call('session/delete', { sessionId })).result).toEqual({});
  expect((await second.call('session/list', {})).result).toEqual({ sessions: [] });
  second.end();
  expect(await second.exit).toBe(0);
});

test('lousho acp without --sessions offers no session loading', async () => {
  const acp = acpProcess([fixture, '--coding'], mockModel([]));
  expect((await acp.call('initialize', { protocolVersion: 1 })).result).toMatchObject({ agentCapabilities: { loadSession: false, sessionCapabilities: { close: {} } } });
  expect((await acp.call('session/list', {})).error).toMatchObject({ code: -32601 });
  acp.end();
  expect(await acp.exit).toBe(0);
});
