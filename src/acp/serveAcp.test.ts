
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { defineTool } from '../tools';
import { createAgent } from '../createAgent';
import { mockModel } from '../testing';
import { serveAcp } from './serveAcp';

test('ACP returns the build evidence and retries verification in the same session', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'lousho-acp-verify-'));
  const page = join(cwd, 'page.tsx');
  const input = new PassThrough();
  const lines = createInterface({ input });
  const provider = mockModel([
    'Edited the page.',
    { toolCalls: [{ name: 'repair_page', args: {} }] },
    'Repaired the page.',
  ]);
  const agent = createAgent({
    provider,
    tools: [defineTool({
      name: 'repair_page',
      description: 'Fixes the test page',
      input: z.object({}),
      execute: async () => {
        await writeFile(page, 'fixed');
        return 'Wrote fixed page.';
      },
    })],
  });
  const statuses: string[] = [];
  let report: unknown;
  let promptResult: unknown;
  try {
    await writeFile(page, 'broken');
    const serving = serveAcp(agent, {
      input: lines,
      verification: {
        cwd,
        profile: {
          version: 1,
          checks: [{
            id: 'build',
            executable: process.execPath,
            args: ['-e', "process.exitCode = require('node:fs').readFileSync('page.tsx', 'utf8') === 'fixed' ? 0 : 1"],
          }],
        },
        fingerprint: () => readFile(page, 'utf8'),
      },
      write(line) {
        const message = JSON.parse(line);
        if (message.id === 1) {
          input.write(JSON.stringify({
            jsonrpc: '2.0', id: 2, method: 'session/prompt',
            params: { sessionId: message.result.sessionId, prompt: [{ type: 'text', text: 'Fix this workspace' }] },
          }) + '\n');
        }
        if (message.method === '_lousho.com/verification' && message.params.type === 'check') {
          statuses.push(message.params.check.status);
        }
        if (message.method === '_lousho.com/verification' && message.params.type === 'finished') report = message.params.report;
        if (message.id === 2) {
          promptResult = message.result;
          input.end();
        }
      },
    });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new' }) + '\n');
    await serving;
    expect(statuses).toEqual(['failed', 'passed']);
    expect(report).toMatchObject({ status: 'verified' });
    expect(promptResult).toEqual({ stopReason: 'end_turn' });
    expect(provider.calls).toHaveLength(3)
    expect(JSON.stringify(provider.calls[1]?.messages)).toContain('Required workspace checks failed');
  } finally {
    lines.close();
    await agent.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('ACP identifies a pending question and accepts an answer in the same session', async () => {
  const input = new PassThrough();
  const lines = createInterface({ input });
  const provider = mockModel([
    { toolCalls: [{ name: 'ask_question', args: { question: 'Which city?', options: ['Lisbon', 'Porto'] } }] },
    'Answered.',
  ]);
  const agent = createAgent({ provider, askQuestion: true });
  const send = (id: number, method: string, params?: object) =>
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  let sessionId: string;
  let question: unknown;
  let result: unknown;
  try {
    const serving = serveAcp(agent, {
      input: lines,
      write(line) {
        const message = JSON.parse(line);
        if (message.id === 1) {
          sessionId = message.result.sessionId;
          send(2, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Ask about a city' }] });
        }
        if (message.id === 2) {
          question = message.result?._meta?.['lousho.com/question'];
          send(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Porto' }] });
        }
        if (message.id === 3) {
          result = message.result;
          input.end();
        }
      },
    });
    send(1, 'session/new');
    await serving;
    expect(question).toMatchObject({ id: expect.any(String), text: 'Which city?', choices: ['Lisbon', 'Porto'] });
    expect(result).toEqual({ stopReason: 'end_turn' });
    expect(JSON.stringify(provider.calls[1]?.messages)).toContain('Porto');
  } finally {
    lines.close();
    await agent.close();
  }
});
