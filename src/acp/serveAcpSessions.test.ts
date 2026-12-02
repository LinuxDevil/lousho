import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { createAgent, type SimpleAgent } from '../createAgent';
import { mockModel, type MockTurn } from '../testing';
import { defineTool } from '../tools';
import { OwnedResources, type AgentSessionContext } from './sessionContext';
import { serveAcp, type ServeAcpOptions } from './serveAcp';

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

function connect(source: Parameters<typeof serveAcp>[0], options: Partial<ServeAcpOptions> = {}) {
  const input = new PassThrough();
  const lines = createInterface({ input });
  const replies = new Map<number | string, (message: Message) => void>();
  const received: Message[] = [];
  let onRequest: (message: Message) => void = () => undefined;
  let next = 1;
  const serving = serveAcp(source, {
    ...options,
    input: lines,
    write(line) {
      const message = JSON.parse(line) as Message;
      received.push(message);
      if (message.method && message.id !== undefined) onRequest(message);
      else if (message.id !== undefined) replies.get(message.id)?.(message);
    },
  });
  const send = (message: object) => input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  return {
    received,
    serving,
    send,
    onRequest: (handler: (message: Message) => void) => void (onRequest = handler),
    call: (method: string, params?: object) => new Promise<Message>((resolve) => {
      const id = next++;
      replies.set(id, resolve);
      send({ id, method, params });
    }),
    end: async () => {
      input.end();
      await serving;
      lines.close();
    },
  };
}

const prompt = (sessionId: string, value: string) => ({ sessionId, prompt: [{ type: 'text', text: value }] });
const chunks = (received: Message[], sessionId: string) => received
  .filter((m) => m.method === 'session/update' && m.params.sessionId === sessionId && m.params.update.sessionUpdate === 'agent_message_chunk')
  .map((m) => m.params.update.content.text)
  .join('');

let roots: string[] = [];
beforeEach(async () => {
  roots = [await mkdtemp(join(tmpdir(), 'lousho-acp-a-')), await mkdtemp(join(tmpdir(), 'lousho-acp-b-'))];
});
afterEach(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

test('factory mode builds one agent per session, bound to its cwd, and closes it at EOF', async () => {
  const contexts: AgentSessionContext[] = [];
  const agents: SimpleAgent[] = [];
  const closes: Array<{ mock: { calls: unknown[] } }> = [];
  const chdir = vi.spyOn(process, 'chdir');
  const client = connect({
    factory: (context) => {
      contexts.push(context);
      const agent = createAgent({ provider: mockModel([`root is ${context.workspace.cwd}`]) });
      const close = vi.fn(agent.close);
      agent.close = close;
      closes.push(close);
      agents.push(agent);
      return agent;
    },
  });
  try {
    const a = await client.call('session/new', { cwd: roots[0], mcpServers: [] });
    const b = await client.call('session/new', { cwd: roots[1], mcpServers: [] });
    const [first, second] = [a.result.sessionId as string, b.result.sessionId as string];
    expect(first).not.toBe(second);
    expect(contexts.map((c) => c.sessionId)).toEqual([first, second]);
    expect(contexts.map((c) => c.workspace)).toEqual([
      { cwd: roots[0], allowedRoots: [roots[0]] },
      { cwd: roots[1], allowedRoots: [roots[1]] },
    ]);
    expect(agents[0]).not.toBe(agents[1]);
    expect((await client.call('session/prompt', prompt(first, 'where?'))).result).toEqual({ stopReason: 'end_turn' });
    expect((await client.call('session/prompt', prompt(second, 'where?'))).result).toEqual({ stopReason: 'end_turn' });
    expect(chunks(client.received, first)).toBe(`root is ${roots[0]}`);
    expect(chunks(client.received, second)).toBe(`root is ${roots[1]}`);
    expect(contexts.some((c) => c.lifetimeSignal.aborted)).toBe(false);
    await client.end();
    expect(contexts.every((c) => c.lifetimeSignal.aborted)).toBe(true);
    expect(closes.map((close) => close.mock.calls.length)).toEqual([1, 1]);
    expect(chdir).not.toHaveBeenCalled();
  } finally {
    chdir.mockRestore();
    await client.end();
  }
});

test('factory mode rejects a relative or missing cwd and session MCP servers without building an agent', async () => {
  const factory = vi.fn(() => createAgent({ provider: mockModel([]) }));
  const client = connect({ factory });
  try {
    const relative = await client.call('session/new', { cwd: 'some/dir', mcpServers: [] });
    const missing = await client.call('session/new', { mcpServers: [] });
    const mcp = await client.call('session/new', { cwd: roots[0], mcpServers: [{ name: 'x', command: 'x', args: [], env: [] }] });
    expect(relative.error).toMatchObject({ code: -32602, message: expect.stringContaining('absolute') });
    expect(missing.error).toMatchObject({ code: -32602, message: expect.stringContaining('absolute') });
    expect(mcp.error).toMatchObject({ code: -32602, message: expect.stringContaining('MCP') });
    expect(factory).not.toHaveBeenCalled();
  } finally {
    await client.end();
  }
});

test('shared mode accepts its own root, rejects a foreign cwd or MCP servers, and never closes the borrowed agent', async () => {
  const agent = createAgent({ provider: mockModel([]) });
  const close = vi.fn(agent.close);
  agent.close = close;
  const rooted = createAgent({ provider: mockModel([]), projectInstructions: { cwd: roots[0] } });
  const client = connect(agent);
  const scoped = connect(rooted);
  try {
    expect((await client.call('session/new')).result.sessionId).toEqual(expect.any(String));
    expect((await client.call('session/new', { cwd: process.cwd(), mcpServers: [] })).result.sessionId).toEqual(expect.any(String));
    const foreign = await client.call('session/new', { cwd: roots[1], mcpServers: [] });
    const relative = await client.call('session/new', { cwd: 'nested', mcpServers: [] });
    const mcp = await client.call('session/new', { cwd: process.cwd(), mcpServers: [{ name: 'x', command: 'x', args: [], env: [] }] });
    expect(foreign.error).toMatchObject({ code: -32602, message: expect.stringContaining(roots[1]) });
    expect(relative.error).toMatchObject({ code: -32602, message: expect.stringContaining('absolute') });
    expect(mcp.error).toMatchObject({ code: -32602, message: expect.stringContaining('MCP') });
    expect((await scoped.call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId).toEqual(expect.any(String));
    expect((await scoped.call('session/new', { cwd: process.cwd(), mcpServers: [] })).error).toMatchObject({ code: -32602 });
    await client.end();
    await scoped.end();
    expect(close).not.toHaveBeenCalled();
  } finally {
    await client.end();
    await scoped.end();
    await agent.close();
    await rooted.close();
  }
});

test('a failing factory or agent initialization registers no session and releases what was built', async () => {
  let attempt = 0;
  const failed = createAgent({ provider: mockModel([]) });
  const failedClose = vi.fn(failed.close);
  failed.close = failedClose;
  failed.ready = async () => { throw new Error('MCP server unavailable'); };
  const client = connect({
    factory: () => {
      attempt += 1;
      if (attempt === 1) throw new Error('cannot build agent');
      return failed;
    },
  });
  try {
    const thrown = await client.call('session/new', { cwd: roots[0], mcpServers: [] });
    const notReady = await client.call('session/new', { cwd: roots[0], mcpServers: [] });
    expect(thrown.error).toMatchObject({ code: -32603, message: 'cannot build agent' });
    expect(notReady.error).toMatchObject({ code: -32603, message: 'MCP server unavailable' });
    expect(failedClose).toHaveBeenCalledTimes(1);
    await client.end();
    expect(failedClose).toHaveBeenCalledTimes(1);
  } finally {
    await client.end();
  }
});

test('owned resources are released in reverse order once, even when one fails or dispose runs twice', async () => {
  const order: string[] = [];
  const resources = new OwnedResources();
  resources.add(() => void order.push('agent'));
  resources.add(() => { order.push('session'); throw new Error('already gone'); });
  resources.add(async () => void order.push('verification'));
  await Promise.all([resources.dispose(), resources.dispose()]);
  await resources.dispose();
  expect(order).toEqual(['verification', 'session', 'agent']);
});

const approvalTool = (ran: string[]) => defineTool({
  name: 'write_note',
  description: 'Writes a note',
  input: z.object({ note: z.string() }),
  needsApproval: true,
  execute: async ({ note }) => {
    ran.push(note);
    return 'Written';
  },
});
const writeNote = (note: string): MockTurn[] => [{ toolCalls: [{ name: 'write_note', args: { note } }] }, 'Done.'];

test('factory mode resolves each approval through the session that asked for it', async () => {
  const ran: string[] = [];
  const agents = new Map<string, SimpleAgent>();
  const client = connect({
    factory: (context) => {
      const agent = createAgent({ provider: mockModel(writeNote(context.workspace.cwd)), tools: [approvalTool(ran)] });
      agents.set(context.sessionId, agent);
      return agent;
    },
  });
  const asked: Message[] = [];
  try {
    const first = (await client.call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId as string;
    const second = (await client.call('session/new', { cwd: roots[1], mcpServers: [] })).result.sessionId as string;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    client.onRequest((message) => {
      asked.push(message);
      if (message.params.sessionId === first) {
        void pending.then(() => client.send({ id: message.id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } }));
      } else {
        client.send({ id: message.id, result: { outcome: { outcome: 'selected', optionId: 'reject' } } });
      }
    });
    const firstTurn = client.call('session/prompt', prompt(first, 'note'));
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect((await agents.get(first)!.approvals.list()).length).toBe(1);
    expect(await agents.get(second)!.approvals.list()).toEqual([]);
    expect((await client.call('session/prompt', prompt(second, 'note'))).result).toEqual({ stopReason: 'end_turn' });
    release();
    expect((await firstTurn).result).toEqual({ stopReason: 'end_turn' });
    expect(asked.map((m) => m.params.sessionId)).toEqual([first, second]);
    expect(ran).toEqual([roots[0]]);
  } finally {
    await client.end();
  }
});

test('shared mode keeps one session\'s approval decisions out of another session', async () => {
  const ran: string[] = [];
  const notes = ['from-a', 'from-b'];
  const provider = mockModel([
    { toolCalls: [{ name: 'write_note', args: { note: notes[0] } }] },
    { toolCalls: [{ name: 'write_note', args: { note: notes[1] } }] },
    'Done.',
    'Done.',
  ]);
  const agent = createAgent({ provider, tools: [approvalTool(ran)] });
  const client = connect(agent);
  const asked: Message[] = [];
  try {
    const first = (await client.call('session/new')).result.sessionId as string;
    const second = (await client.call('session/new')).result.sessionId as string;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    client.onRequest((message) => {
      asked.push(message);
      const allow = message.params.sessionId === first;
      const reply = () => client.send({ id: message.id, result: { outcome: { outcome: 'selected', optionId: allow ? 'allow' : 'reject' } } });
      if (allow) void gate.then(reply);
      else reply();
    });
    const firstTurn = client.call('session/prompt', prompt(first, 'note'));
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    const secondTurn = await client.call('session/prompt', prompt(second, 'note'));
    release();
    expect((await firstTurn).result).toEqual({ stopReason: 'end_turn' });
    expect(secondTurn.result).toEqual({ stopReason: 'end_turn' });
    expect(asked.map((m) => [m.params.sessionId, m.params.toolCall.rawInput.note])).toEqual([[first, 'from-a'], [second, 'from-b']]);
    expect(ran).toEqual(['from-a']);
    expect(await agent.approvals.list()).toEqual([]);
  } finally {
    await client.end();
    await agent.close();
  }
});
