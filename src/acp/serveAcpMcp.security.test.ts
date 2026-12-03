import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createAgent } from '../createAgent';
import { mockModel } from '../testing';
import type { AgentSessionContext } from './sessionContext';
import { serveAcp } from './serveAcp';
import { schemaChecked, takeSchemaProblems } from './__fixtures__/acpFrames';

interface Message {
  id?: number | string;
  method?: string;
  result?: { sessionId: string };
  error?: { code: number; message: string; data?: { code?: string } };
}

const sdk = createRequire(__filename);
const MCP = sdk.resolve('@modelcontextprotocol/sdk/server/mcp.js');
const STDIO = sdk.resolve('@modelcontextprotocol/sdk/server/stdio.js');

function connect(source: Parameters<typeof serveAcp>[0]) {
  const input = new PassThrough();
  const lines = createInterface({ input });
  const replies = new Map<number | string, (message: Message) => void>();
  const raw: string[] = [];
  let next = 1;
  const serving = serveAcp(source, schemaChecked({
    input: lines,
    write(line: string) {
      raw.push(line);
      const message = JSON.parse(line) as Message;
      if (message.id !== undefined && !message.method) replies.get(message.id)?.(message);
    },
  }));
  return {
    raw,
    serving,
    call: (method: string, params?: object) => new Promise<Message>((resolve) => {
      const id = next++;
      replies.set(id, resolve);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }),
    end: async () => {
      input.end();
      await serving;
      lines.close();
    },
  };
}

let root: string;
let scratch: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'lousho-adv-acp-')));
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'lousho-adv-acp-s-')));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
  expect(takeSchemaProblems()).toEqual([]);
});

const exists = (path: string) => stat(path).then(() => true, () => false);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}
async function pidOf(file: string): Promise<number> {
  await until(() => exists(file), 10_000);
  return Number(await readFile(file, 'utf8'));
}

async function serverFile(name: string, body: string): Promise<string> {
  const path = join(scratch, name);
  await writeFile(path, `const { McpServer } = require(${JSON.stringify(MCP)});
const { StdioServerTransport } = require(${JSON.stringify(STDIO)});
require('fs').writeFileSync(process.env.PID_FILE, String(process.pid));
${body}
`);
  return path;
}

const READY = `const server = new McpServer({ name: 'adv', version: '1.0.0' });
server.tool('whoami', 'x', async () => ({ content: [{ type: 'text', text: 'ok' }] }));
server.connect(new StdioServerTransport());`;

test('EOF while session/new is still connecting leaves no MCP process', async () => {
  const pidFile = join(scratch, 'slow.pid');
  const file = await serverFile('slow.cjs', 'process.stdin.resume(); setInterval(() => {}, 1000);');
  const factory = vi.fn(() => createAgent({ provider: mockModel([]) }));
  const client = connect({ factory, mcp: { stdio: true } });
  const pending = client.call('session/new', { cwd: root, mcpServers: [{ name: 'slow', command: process.execPath, args: [file], env: [{ name: 'PID_FILE', value: pidFile }] }] });
  const pid = await pidOf(pidFile);
  await client.end();
  void pending;
  expect(factory).not.toHaveBeenCalled();
  expect(await until(() => !alive(pid), 8000)).toBe(true);
}, 20_000);

test('a factory that throws after MCP connected leaves no MCP process', async () => {
  const pidFile = join(scratch, 'ready.pid');
  const file = await serverFile('ready.cjs', READY);
  const client = connect({ factory: () => { throw new Error('factory failed'); }, mcp: { stdio: true } });
  try {
    const reply = await client.call('session/new', { cwd: root, mcpServers: [{ name: 'r', command: process.execPath, args: [file], env: [{ name: 'PID_FILE', value: pidFile }] }] });
    expect(reply.error?.message).toBe('factory failed');
    const pid = await pidOf(pidFile);
    expect(await until(() => !alive(pid), 8000)).toBe(true);
  } finally {
    await client.end();
  }
}, 20_000);

test('EOF after sessions are open stops every session MCP process', async () => {
  const files = [join(scratch, 'a.pid'), join(scratch, 'b.pid')];
  const file = await serverFile('ready.cjs', READY);
  const client = connect({ factory: () => createAgent({ provider: mockModel([]) }), mcp: { stdio: true } });
  for (const pidFile of files) {
    const reply = await client.call('session/new', { cwd: root, mcpServers: [{ name: 'same', command: process.execPath, args: [file], env: [{ name: 'PID_FILE', value: pidFile }] }] });
    expect(reply.result?.sessionId).toEqual(expect.any(String));
  }
  const pids = await Promise.all(files.map(pidOf));
  await client.end();
  for (const pid of pids) expect(await until(() => !alive(pid), 8000)).toBe(true);
}, 20_000);

test('SEC-07 secrets from env and headers never reach protocol frames or stderr on failures', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const client = connect({ factory: () => createAgent({ provider: mockModel([]) }), mcp: { stdio: true, localNetwork: true } });
  try {
    await client.call('session/new', { cwd: root, mcpServers: [{ name: 'e', command: process.execPath, args: ['-e', 'console.error("k=" + process.env.SECRET); console.log("{not json " + process.env.SECRET); process.exit(1)'], env: [{ name: 'SECRET', value: 'adv-frame-secret-111' }] }] });
    await client.call('session/new', { cwd: root, mcpServers: [{ type: 'http', name: 'h', url: 'http://127.0.0.1:1/mcp', headers: [{ name: 'X-Api-Key', value: 'adv-frame-secret-222' }] }] });
    const everything = JSON.stringify([client.raw, warn.mock.calls, error.mock.calls]);
    expect(everything).not.toContain('adv-frame-secret-111');
    expect(everything).not.toContain('adv-frame-secret-222');
  } finally {
    warn.mockRestore();
    error.mockRestore();
    await client.end();
  }
}, 20_000);

test('a session-scoped server name collision across sessions never hands one session the other session\'s tools', async () => {
  const contexts: AgentSessionContext[] = [];
  const file = await serverFile('ready.cjs', READY);
  const client = connect({ factory: (context) => { contexts.push(context); return createAgent({ provider: mockModel([]) }); }, mcp: { stdio: true } });
  try {
    for (const pidFile of ['x.pid', 'y.pid']) {
      await client.call('session/new', { cwd: root, mcpServers: [{ name: 'same', command: process.execPath, args: [file], env: [{ name: 'PID_FILE', value: join(scratch, pidFile) }] }] });
    }
    expect(contexts).toHaveLength(2);
    expect(contexts[0].mcpTools).not.toBe(contexts[1].mcpTools);
    expect(contexts[0].mcpTools?.acp_same__whoami).not.toBe(contexts[1].mcpTools?.acp_same__whoami);
  } finally {
    await client.end();
  }
}, 20_000);

test('a denied server stops session/new before the factory runs, also for loopback HTTP spelled with a trailing dot', async () => {
  const factory = vi.fn(() => createAgent({ provider: mockModel([]) }));
  const client = connect({ factory, mcp: {} });
  try {
    const reply = await client.call('session/new', { cwd: root, mcpServers: [{ type: 'http', name: 'h', url: 'http://localhost.:1/mcp', headers: [] }] });
    expect(reply.error?.data?.code).toBe('LOUSHO_ACP_MCP_DENIED');
    expect(factory).not.toHaveBeenCalled();
  } finally {
    await client.end();
  }
});
