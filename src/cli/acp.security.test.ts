import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { mockModel } from '../testing';
import { parseAcpArgs, runAcp } from './acp';

interface Message {
  id?: number | string;
  method?: string;
  error?: { code: number; message: string; data?: { code?: string } };
}

const fixture = join(__dirname, '__fixtures__', 'dev-module', 'config.ts');

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'lousho-adv-cli-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function acpClient(args: string[]) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const replies = new Map<number | string, (message: Message) => void>();
  let buffered = '';
  stdout.on('data', (chunk: Buffer) => {
    buffered += chunk.toString();
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line) as Message;
      if (message.id !== undefined && !message.method) replies.get(message.id)?.(message);
    }
  });
  let next = 1;
  const exit = runAcp(args, { stdin, stdout, stderr, overrides: { provider: mockModel([]) } });
  return {
    exit,
    end: () => stdin.end(),
    call: (method: string, params: object) => new Promise<Message>((resolve) => {
      const id = next++;
      replies.set(id, resolve);
      stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    }),
  };
}

test('--mcp-local-network does not turn on stdio and no flag allows workspace executables', async () => {
  const client = acpClient([fixture, '--coding', '--mcp-local-network']);
  try {
    const stdio = await client.call('session/new', { cwd: root, mcpServers: [{ name: 's', command: process.execPath, args: ['-e', ''], env: [] }] });
    expect(stdio.error?.data?.code).toBe('LOUSHO_ACP_MCP_DENIED');
  } finally {
    client.end();
    expect(await client.exit).toBe(0);
  }
  const both = acpClient([fixture, '--coding', '--mcp-stdio', '--mcp-local-network']);
  try {
    const inside = await both.call('session/new', { cwd: root, mcpServers: [{ name: 's', command: join(root, 'x'), args: [], env: [] }] });
    expect(inside.error?.data?.code).toBe('LOUSHO_ACP_MCP_DENIED');
  } finally {
    both.end();
    expect(await both.exit).toBe(0);
  }
});

test('mcp flags cannot be smuggled with values or without --coding', () => {
  for (const args of [
    [fixture, '--mcp-stdio'],
    [fixture, '--mcp-local-network'],
    [fixture, '--coding', '--mcp-stdio=true'],
    [fixture, '--coding', '--mcp-workspace-executables'],
  ]) {
    expect(() => parseAcpArgs(args), args.join(' ')).toThrow();
  }
});

test('without --coding every client MCP server is refused as unsupported', async () => {
  const client = acpClient([fixture]);
  try {
    const reply = await client.call('session/new', { cwd: process.cwd(), mcpServers: [{ type: 'http', name: 'h', url: 'https://example.com/mcp', headers: [] }] });
    expect(reply.error?.data?.code).toBe('LOUSHO_ACP_MCP_UNSUPPORTED');
  } finally {
    client.end();
    await client.exit;
  }
});
