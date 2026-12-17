import { mkdtemp, realpath, rm } from 'node:fs/promises';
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
import { schemaChecked, takeSchemaProblems } from './__fixtures__/acpFrames';

interface Message {
  id?: number | string;
  method?: string;
  params: {
    sessionId: string;
    update: { sessionUpdate: string; status?: string; content: { text: string } };
    toolCall: { rawInput: { note: string } };
    runId?: string;
    _meta?: Record<string, unknown>;
  };
  result: { sessionId: string; stopReason?: string };
  error?: { code: number; message: string };
}

function connect(source: Parameters<typeof serveAcp>[0], options: Partial<ServeAcpOptions> = {}) {
  const input = new PassThrough();
  const lines = createInterface({ input });
  const replies = new Map<number | string, (message: Message) => void>();
  const received: Message[] = [];
  let onRequest: (message: Message) => void = () => undefined;
  let next = 1;
  const serving = serveAcp(source, schemaChecked({
    ...options,
    input: lines,
    write(line) {
      const message = JSON.parse(line) as Message;
      received.push(message);
      if (message.method && message.id !== undefined) onRequest(message);
      else if (message.id !== undefined) replies.get(message.id)?.(message);
    },
  }));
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
  expect(takeSchemaProblems()).toEqual([]);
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
    expect(mcp.error).toMatchObject({ code: -32603, message: expect.stringContaining('MCP'), data: { code: 'LOUSHO_ACP_MCP_UNSUPPORTED' } });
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
    expect(mcp.error).toMatchObject({ code: -32603, message: expect.stringContaining('MCP'), data: { code: 'LOUSHO_ACP_MCP_UNSUPPORTED' } });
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

const updatesOf = (received: Message[], sessionId: string) => received.filter((m) => m.method === 'session/update' && m.params.sessionId === sessionId);
const turnIdOf = (message: Message) => message.params._meta?.['lousho.com/turnId'];
const choose = (client: ReturnType<typeof connect>, message: Message, optionId: string) =>
  client.send({ id: message.id, result: { outcome: { outcome: 'selected', optionId } } });
const noteAgent = (ran: string[], tail: MockTurn[] = []) => (context: AgentSessionContext) => createAgent({
  provider: mockModel([{ toolCalls: [{ name: 'write_note', args: { note: context.workspace.cwd } }] }, `done in ${context.workspace.cwd}`, ...tail]),
  tools: [approvalTool(ran)],
});

test('SES-01 interleaved prompts on two sessions keep cwd, approvals, updates and turn ids apart', async () => {
  const ran: string[] = [];
  const client = connect({ factory: noteAgent(ran) });
  const asked: Message[] = [];
  client.onRequest((message) => asked.push(message));
  try {
    const a = (await client.call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId;
    const b = (await client.call('session/new', { cwd: roots[1], mcpServers: [] })).result.sessionId;
    const turnA = client.call('session/prompt', prompt(a, 'note'));
    const turnB = client.call('session/prompt', prompt(b, 'note'));
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    const askedBy = (sessionId: string) => asked.find((m) => m.params.sessionId === sessionId)!;
    expect(askedBy(a).params.toolCall.rawInput.note).toBe(roots[0]);
    expect(askedBy(b).params.toolCall.rawInput.note).toBe(roots[1]);
    choose(client, askedBy(b), 'allow');
    expect((await turnB).result).toEqual({ stopReason: 'end_turn' });
    choose(client, askedBy(a), 'reject');
    expect((await turnA).result).toEqual({ stopReason: 'end_turn' });
    expect(ran).toEqual([roots[1]]);
    expect(chunks(client.received, a)).toBe(`done in ${roots[0]}`);
    expect(chunks(client.received, b)).toBe(`done in ${roots[1]}`);
    const idsA = new Set(updatesOf(client.received, a).map(turnIdOf));
    const idsB = new Set(updatesOf(client.received, b).map(turnIdOf));
    expect(idsA.size).toBe(1);
    expect(idsB.size).toBe(1);
    expect([...idsA][0]).not.toBe([...idsB][0]);
  } finally {
    await client.end();
  }
});

test('ACP-05 session/cancel ends only that session\'s turn as cancelled and settles its pending permission', async () => {
  const ran: string[] = [];
  const client = connect({ factory: noteAgent(ran, ['again']) });
  const asked: Message[] = [];
  client.onRequest((message) => asked.push(message));
  try {
    const a = (await client.call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId;
    const b = (await client.call('session/new', { cwd: roots[1], mcpServers: [] })).result.sessionId;
    const turnA = client.call('session/prompt', prompt(a, 'note'));
    const turnB = client.call('session/prompt', prompt(b, 'note'));
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    client.send({ method: 'session/cancel', params: { sessionId: a } });
    expect((await turnA).result).toEqual({ stopReason: 'cancelled' });
    const toolUpdatesA = updatesOf(client.received, a).filter((m) => m.params.update.sessionUpdate === 'tool_call_update').map((m) => m.params.update);
    expect(toolUpdatesA.some((update) => update.status === 'completed')).toBe(false);
    expect(toolUpdatesA.find((update) => update.status === 'failed')).toMatchObject({ content: [{ type: 'content', content: { type: 'text', text: 'Cancelled.' } }] });
    const askedBy = (sessionId: string) => asked.find((m) => m.params.sessionId === sessionId)!;
    choose(client, askedBy(a), 'allow');
    choose(client, askedBy(b), 'allow');
    expect((await turnB).result).toEqual({ stopReason: 'end_turn' });
    expect(ran).toEqual([roots[1]]);
    const outcomes = client.received.filter((m) => m.method === '_lousho.com/task_outcome');
    expect(outcomes.map((m) => [m.params.sessionId, (m.params as unknown as { status: string }).status])).toEqual([[a, 'cancelled'], [b, 'unverified']]);
    const again = await client.call('session/prompt', prompt(a, 'again'));
    expect(again.error ?? again.result).toEqual({ stopReason: 'end_turn' });
    expect(asked).toHaveLength(2);
  } finally {
    await client.end();
  }
});

test('R-09 a second prompt while one is running is refused and the first one finishes', async () => {
  const ran: string[] = [];
  const client = connect({ factory: noteAgent(ran, ['again']) });
  const asked: Message[] = [];
  client.onRequest((message) => asked.push(message));
  try {
    const a = (await client.call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId;
    const first = client.call('session/prompt', prompt(a, 'note'));
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    const second = await client.call('session/prompt', prompt(a, 'again'));
    expect(second.error).toMatchObject({ code: -32600, message: expect.stringContaining('already running') });
    choose(client, asked[0]!, 'allow');
    expect((await first).result).toEqual({ stopReason: 'end_turn' });
    expect((await client.call('session/prompt', prompt(a, 'again'))).result).toEqual({ stopReason: 'end_turn' });
    expect(ran).toEqual([roots[0]]);
  } finally {
    await client.end();
  }
});

test('T-05 EOF with an active turn and a pending permission cancels the turn, releases the agent and resolves serve', async () => {
  const ran: string[] = [];
  const contexts: AgentSessionContext[] = [];
  const closes: Array<{ mock: { calls: unknown[] } }> = [];
  const build = noteAgent(ran);
  const client = connect({
    factory: (context) => {
      contexts.push(context);
      const agent = build(context);
      const close = vi.fn(agent.close);
      agent.close = close;
      closes.push(close);
      return agent;
    },
  });
  const asked: Message[] = [];
  client.onRequest((message) => asked.push(message));
  const a = (await client.call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId;
  const turn = client.call('session/prompt', prompt(a, 'note'));
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  await client.end();
  expect((await turn).result).toEqual({ stopReason: 'cancelled' });
  expect(contexts[0]!.lifetimeSignal.aborted).toBe(true);
  expect(closes.map((close) => close.mock.calls.length)).toEqual([1]);
  expect(ran).toEqual([]);
  await client.end();
  expect(closes.map((close) => close.mock.calls.length)).toEqual([1]);
});

test('SES-02 a session/new racing close is rolled back and a prompt racing close settles', async () => {
  const contexts: AgentSessionContext[] = [];
  const closes: Array<{ mock: { calls: unknown[] } }> = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const ran: string[] = [];
  const build = noteAgent(ran);
  const client = connect({
    factory: (context) => {
      contexts.push(context);
      const agent = build(context);
      const close = vi.fn(agent.close);
      agent.close = close;
      closes.push(close);
      if (contexts.length === 2) {
        const ready = agent.ready;
        agent.ready = async () => { await gate; await ready(); };
      }
      return agent;
    },
  });
  const a = (await client.call('session/new', { cwd: roots[0], mcpServers: [] })).result.sessionId;
  const late = client.call('session/new', { cwd: roots[1], mcpServers: [] });
  await vi.waitFor(() => expect(contexts).toHaveLength(2));
  const turn = client.call('session/prompt', prompt(a, 'note'));
  const ending = client.end();
  await vi.waitFor(() => expect(contexts[0]!.lifetimeSignal.aborted).toBe(true));
  release();
  await ending;
  expect((await late).error).toMatchObject({ code: -32603, message: expect.stringContaining('closing') });
  const settled = await turn;
  expect(settled.error ?? settled.result).toEqual({ stopReason: 'cancelled' });
  expect(contexts.map((c) => c.lifetimeSignal.aborted)).toEqual([true, true]);
  expect(closes.map((close) => close.mock.calls.length)).toEqual([1, 1]);
  expect(ran).toEqual([]);
});

test('T-05 EOF while a session/new is still building aborts its lifetime signal and resolves serve', async () => {
  let started!: () => void;
  const building = new Promise<void>((resolve) => (started = resolve));
  const client = connect({
    factory: (context) => new Promise<SimpleAgent>((_, reject) => {
      context.lifetimeSignal.addEventListener('abort', () => reject(new Error('aborted while building')));
      started();
    }),
  });
  const late = client.call('session/new', { cwd: roots[0], mcpServers: [] });
  await building;
  await client.end();
  expect((await late).error).toBeDefined();
});

test('R-11 every update of a turn carries the same turn id, its task outcome run id, and turns differ', async () => {
  const ran: string[] = [];
  const agent = createAgent({
    provider: mockModel([{ toolCalls: [{ name: 'write_note', args: { note: 'one' } }] }, 'first', 'second']),
    tools: [approvalTool(ran)],
  });
  const client = connect(agent);
  client.onRequest((message) => choose(client, message, 'allow'));
  try {
    const a = (await client.call('session/new')).result.sessionId;
    const turnIds: unknown[] = [];
    for (const value of ['note', 'again']) {
      const before = client.received.length;
      expect((await client.call('session/prompt', prompt(a, value))).result).toEqual({ stopReason: 'end_turn' });
      const slice = client.received.slice(before);
      const updates = updatesOf(slice, a);
      expect(updates.length).toBeGreaterThan(0);
      const ids = new Set(updates.map(turnIdOf));
      expect(ids.size).toBe(1);
      const [id] = [...ids];
      expect(id).toEqual(expect.any(String));
      expect(slice.find((m) => m.method === '_lousho.com/task_outcome')?.params.runId).toBe(id);
      expect(updates.every((m) => Object.keys(m.params).sort().join() === '_meta,sessionId,update')).toBe(true);
      turnIds.push(id);
    }
    expect(updatesOf(client.received, a).map((m) => m.params.update.sessionUpdate)).toEqual(
      expect.arrayContaining(['tool_call', 'tool_call_update', 'agent_message_chunk'])
    );
    expect(turnIds[0]).not.toBe(turnIds[1]);
    expect(ran).toEqual(['one']);
  } finally {
    await client.end();
    await agent.close();
  }
});

const mcpFixture = join(__dirname, '__fixtures__', 'mcpServer.cjs');
const mcpServer = (secret: string) => ({ name: 'creds', command: process.execPath, args: [mcpFixture], env: [{ name: 'SECRET', value: secret }] });
const runTool = async (context: AgentSessionContext) => {
  const result = await context.mcpTools?.acp_creds__whoami?.execute?.({}, {} as never) as { text: string };
  return JSON.parse(result.text) as { secret: string; cwd: string };
};

test('S6-c initialize advertises HTTP MCP only when the factory accepts session MCP servers', async () => {
  const factory = () => createAgent({ provider: mockModel([]) });
  const plain = connect({ factory });
  const enabled = connect({ factory, mcp: {} });
  try {
    const capabilities = async (client: ReturnType<typeof connect>) =>
      ((await client.call('initialize', { protocolVersion: 1 })).result as unknown as { agentCapabilities: Record<string, unknown> }).agentCapabilities;
    expect((await capabilities(plain)).mcpCapabilities).toBeUndefined();
    expect((await capabilities(enabled)).mcpCapabilities).toEqual({ http: true, sse: false });
  } finally {
    await plain.end();
    await enabled.end();
  }
});

test('MCP-01 S6-b factory sessions get their own MCP tools and credentials, closed with the session', async () => {
  const contexts: AgentSessionContext[] = [];
  const client = connect({
    factory: (context) => {
      contexts.push(context);
      return createAgent({ provider: mockModel([]), tools: context.mcpTools });
    },
    mcp: { stdio: true },
  });
  try {
    const a = await client.call('session/new', { cwd: roots[0], mcpServers: [mcpServer('alpha-key')] });
    const b = await client.call('session/new', { cwd: roots[1], mcpServers: [mcpServer('bravo-key')] });
    expect(a.result.sessionId).toEqual(expect.any(String));
    expect(b.result.sessionId).toEqual(expect.any(String));
    expect(contexts.map((c) => Object.keys(c.mcpTools ?? {}))).toEqual([['acp_creds__whoami'], ['acp_creds__whoami']]);
    expect(await runTool(contexts[0])).toMatchObject({ secret: 'alpha-key', cwd: await realpath(roots[0]) });
    expect(await runTool(contexts[1])).toMatchObject({ secret: 'bravo-key', cwd: await realpath(roots[1]) });
    expect(JSON.stringify(client.received)).not.toMatch(/alpha-key|bravo-key/);
    await client.end();
    await expect(runTool(contexts[0])).rejects.toThrow();
    await expect(runTool(contexts[1])).rejects.toThrow();
  } finally {
    await client.end();
  }
});

test('MCP-02 a denied stdio server never builds an agent; a failed session/new closes its MCP connections', async () => {
  const contexts: AgentSessionContext[] = [];
  const gated = connect({ factory: vi.fn(() => createAgent({ provider: mockModel([]) })), mcp: {} });
  const failing = connect({
    factory: (context) => {
      contexts.push(context);
      throw new Error('factory failed');
    },
    mcp: { stdio: true, reservedNames: ['github'] },
  });
  try {
    const denied = await gated.call('session/new', { cwd: roots[0], mcpServers: [mcpServer('x')] });
    expect(denied.error).toMatchObject({ code: -32603, message: expect.stringContaining('--mcp-stdio'), data: { code: 'LOUSHO_ACP_MCP_DENIED' } });
    const reserved = await failing.call('session/new', { cwd: roots[0], mcpServers: [{ ...mcpServer('x'), name: 'github' }] });
    expect(reserved.error).toMatchObject({ code: -32602, message: expect.stringContaining('github') });
    expect(contexts).toHaveLength(0);
    const failed = await failing.call('session/new', { cwd: roots[0], mcpServers: [mcpServer('charlie-key')] });
    expect(failed.error).toMatchObject({ message: 'factory failed' });
    expect(contexts).toHaveLength(1);
    expect(contexts[0].lifetimeSignal.aborted).toBe(true);
    await expect(runTool(contexts[0])).rejects.toThrow();
  } finally {
    await gated.end();
    await failing.end();
  }
});
