import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { createAgent } from '../createAgent';
import { defineTool } from '../tools/defineTool';
import { defineRemoteSubagent } from '../subagents/remoteAgent';
import { mockModel, type MockTurn } from '../testing';
import { AgentExecutor } from './AgentExecutor';
import { ToolRegistry } from '../tools';

const SK = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWX1234';

async function runThrowing(thrown: () => unknown, script?: MockTurn[]) {
  const leaky = defineTool({
    name: 'leaky',
    description: 'Fails with a credential',
    input: z.object({}),
    execute: async () => {
      throw thrown();
    },
  });
  const toolRegistry = new ToolRegistry();
  toolRegistry.registerMany([leaky]);
  const events: unknown[] = [];
  const run = AgentExecutor.stream({
    agent: { id: 'a', name: 'A', prompt: 'p', tools: { leaky: { tool: 'leaky' } } },
    toolRegistry,
    input: 'go',
    provider: mockModel(script ?? [{ toolCalls: [{ name: 'leaky', id: 'c1' }] }, 'done']),
  });
  for await (const event of run) events.push(event);
  const result = await run.result.catch((error: unknown) => ({ messages: [], error }));
  return { events: JSON.stringify(events), transcript: JSON.stringify(result.messages) };
}

function expectRedacted(out: { events: string; transcript: string }, secret: string) {
  expect(out.events).not.toContain(secret);
  expect(out.transcript).not.toContain(secret);
}

describe('ADV-2A redaction (SEC-07)', () => {
  it('ADV-R1: a credential in a URL (user:password@host) is redacted from a thrown tool error', async () => {
    const secret = 'Zx9hunter2Passw0rdQ';
    expectRedacted(await runThrowing(() => new Error(`connect failed: postgres://admin:${secret}@db.internal:5432/app`)), secret);
  });

  it('ADV-R2: an AWS secret access key is redacted from a thrown tool error', async () => {
    const secret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    expectRedacted(await runThrowing(() => new Error(`aws_secret_access_key=${secret} rejected`)), secret);
  });

  it('ADV-R3: an AWS access key id is redacted from a thrown tool error', async () => {
    const secret = 'AKIAIOSFODNN7EXAMPLE';
    expectRedacted(await runThrowing(() => new Error(`key ${secret} is not authorized`)), secret);
  });

  it('ADV-R4: a Basic Authorization header value is redacted from a thrown tool error', async () => {
    const secret = Buffer.from('admin:Zx9hunter2Passw0rdQ').toString('base64');
    expectRedacted(await runThrowing(() => new Error(`401 with Authorization: Basic ${secret}`)), secret);
  });

  it('ADV-R5: a Bearer token is redacted from a thrown tool error', async () => {
    const secret = 'abcDEF123456ghiJKL789xyz';
    expectRedacted(await runThrowing(() => new Error(`Authorization: Bearer ${secret}`)), secret);
  });

  it('ADV-R6: a secret in the error cause chain never reaches events or transcript', async () => {
    expectRedacted(await runThrowing(() => new Error('upstream failed', { cause: new Error(`key ${SK}`) })), SK);
  });

  it('ADV-R7: a secret in a thrown non-Error value is redacted', async () => {
    expectRedacted(await runThrowing(() => `raw ${SK}`), SK);
    expectRedacted(await runThrowing(() => ({ toString: () => `obj ${SK}` })), SK);
  });

  it('ADV-R8: a secret in the thrown error name is redacted', async () => {
    expectRedacted(
      await runThrowing(() => {
        const error = new Error('failed');
        error.name = `Error ${SK}`;
        return error;
      }),
      SK
    );
  });

  it('ADV-R9: a secret in a hosted tool error is redacted', async () => {
    const out = await runThrowing(() => new Error('unused'), [{ hostedToolCalls: [{ name: 'web_search', isError: true, result: `upstream rejected key ${SK}` }], text: 'done' }]);
    expect(out.events).not.toContain(SK);
    expect(out.events).toContain('upstream rejected key [redacted]');
  });

  it('ADV-R10: a secret in a provider error reaches the error event redacted', async () => {
    const out = await runThrowing(() => new Error('unused'), [{ error: new Error(`provider 401 for key ${SK}`) }]);
    expect(out.events).not.toContain(SK);
    expect(out.events).toContain('provider 401 for key [redacted]');
  });

  it('ADV-R11: a remote sub-agent error with a secret is redacted in the lead transcript and events', async () => {
    const remote = defineRemoteSubagent({
      description: 'Deployed elsewhere',
      run: async () => {
        throw new Error(`remote failed with Authorization: Bearer ${SK}`);
      },
    });
    const events: unknown[] = [];
    const lead = createAgent({ provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'remote', prompt: 'go', description: 'go' }, id: 'ct' }] }, 'done']), subagents: { remote } });
    const run = lead.stream('go');
    for await (const event of run) events.push(event);
    const result = await run.result;
    expect(JSON.stringify(events)).not.toContain(SK);
    expect(JSON.stringify(result.messages)).not.toContain(SK);
    expect(JSON.stringify(result.messages)).toContain('[redacted]');
  });

  it('ADV-R12: URL credentials in remote sub-agent returned text are redacted', async () => {
    const secret = 'Zx9hunter2Passw0rdQ';
    const remote = defineRemoteSubagent({ description: 'Deployed elsewhere', run: async () => `cloned https://bot:${secret}@git.example.com/repo.git` });
    const lead = createAgent({ provider: mockModel([{ toolCalls: [{ name: 'task', args: { agent: 'remote', prompt: 'go', description: 'go' }, id: 'ct' }] }, 'done']), subagents: { remote } });
    const result = await lead.send('go');
    expect(JSON.stringify(result.messages)).not.toContain(secret);
  });
});
