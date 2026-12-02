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
