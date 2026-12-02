import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { McpStdioServerSpec } from '../../spec/schema';
import { connectMcp } from './connect';

const fixture = join(__dirname, '..', '..', 'acp', '__fixtures__', 'mcpServer.cjs');
const server = (extra: Partial<McpStdioServerSpec> = {}): McpStdioServerSpec => ({ command: process.execPath, args: [fixture], stderr: 'capture', ...extra });

test('S6-d two servers whose tool names collide are rejected instead of silently dropping one', async () => {
  await expect(connectMcp({ 'a.b': server(), a_b: server() })).rejects.toMatchObject({
    code: 'LOUSHO_CONFIG_INVALID',
    message: expect.stringContaining("'a_b__whoami'"),
  });
});

test('distinct server names keep both servers tools', async () => {
  const mcp = await connectMcp({ one: server(), two: server() });
  try {
    expect(Object.keys(mcp.tools).sort()).toEqual(['one__whoami', 'two__whoami']);
  } finally {
    await mcp.close();
  }
});

test('S6-a an aborted signal stops a server that never finishes connecting', async () => {
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(new Error('stop')), 200);
  await expect(connectMcp({ mute: server({ args: ['-e', 'setInterval(() => {}, 1000)'] }) }, { signal: controller.signal })).rejects.toThrow();
  expect(Date.now() - started).toBeLessThan(10_000);
});
