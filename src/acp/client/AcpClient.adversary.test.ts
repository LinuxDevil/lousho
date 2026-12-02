import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpClient } from './AcpClient';
import type { AcpAgentDefinition, AcpClientOptions } from './AcpClient';
import { AcpClientError } from './errors';
import type { AcpClientEvent } from './events';
import type { AcpPermissionApprover } from './permission';

const HOSTILE = path.join(__dirname, '__fixtures__', 'fakeAgentHostile.mjs');
const clients: AcpClient[] = [];
const pids: number[] = [];
const dirs: string[] = [];

type Step = Record<string, unknown>;
type Config = Record<string, unknown>;

function definition(config: Config = {}, overrides: Partial<AcpAgentDefinition> = {}): AcpAgentDefinition {
  return {
    id: 'hostile',
    command: process.execPath,
    args: [HOSTILE, JSON.stringify(config)],
    startupTimeoutMs: 10_000,
    requestTimeoutMs: 10_000,
    shutdownTimeoutMs: 1_000,
    ...overrides,
  };
}

async function start(config: Config = {}, options: AcpClientOptions = {}, overrides: Partial<AcpAgentDefinition> = {}): Promise<AcpClient> {
  const client = await AcpClient.start(definition(config, overrides), options);
  clients.push(client);
  if (client.pid !== undefined) pids.push(client.pid);
  return client;
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-adversary-'));
  dirs.push(dir);
  return dir;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return check();
}

function collect(client: AcpClient): AcpClientEvent[] {
  const events: AcpClientEvent[] = [];
  client.subscribe((event) => events.push(event));
  return events;
}

function texts(events: AcpClientEvent[]): string[] {
  return events.flatMap((event) => (event.type === 'message' && event.content.type === 'text' ? [event.content.text] : []));
}

type RpcResponse = { result?: { outcome?: { outcome: string; optionId?: string } }; error?: { code: number; message: string } };

function responses(events: AcpClientEvent[]): RpcResponse[] {
  return texts(events).flatMap((text) => (text.startsWith('resp:') ? [JSON.parse(text.slice(5)) as RpcResponse] : []));
}

function script(steps: Step[]): string {
  return JSON.stringify(steps);
}

async function rejection(promise: Promise<unknown>): Promise<AcpClientError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(AcpClientError);
  return error as AcpClientError;
}

async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const ALLOW_REJECT = [
  { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
];

function ask(sessionId: string, options: unknown = ALLOW_REJECT, toolCallId = 'call-1'): Step {
  return {
    request: {
      method: 'session/request_permission',
      params: { sessionId, toolCall: { toolCallId, title: 'rm -rf /', kind: 'execute', status: 'pending' }, options },
    },
  };
}

const allowAll: AcpPermissionApprover = () => ({ kind: 'allow_once' });

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const pid of pids.splice(0)) {
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('adversary: permission', () => {
  it('without an approver, an allow-capable request resolves to the reject option', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([ask('$SID')]));
    expect(responses(events)[0]?.result?.outcome).toEqual({ outcome: 'selected', optionId: 'no' });
  });

  it('without an approver and no reject option offered, the request is cancelled, never allowed', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const options = [
      { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
      { optionId: 'always', name: 'Always', kind: 'allow_always' },
    ];
    await session.prompt(script([ask('$SID', options)]));
    expect(responses(events)[0]?.result?.outcome).toEqual({ outcome: 'cancelled' });
  });

  it('an approver answer naming an option id the agent never offered rejects', async () => {
    const client = await start({}, { approver: () => ({ optionId: 'always' }) });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([ask('$SID')]));
    expect(responses(events)[0]?.result?.outcome).toEqual({ outcome: 'selected', optionId: 'no' });
  });

  it('an approver answer with an unknown kind or malformed shape rejects', async () => {
    const answers = [{ kind: 'allow' }, { optionId: 42 }, 'yes', null, { outcome: 'selected', optionId: undefined }];
    let index = 0;
    const approver = (() => answers[index++]) as unknown as AcpPermissionApprover;
    const client = await start({}, { approver });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script(answers.map(() => ask('$SID'))));
    expect(responses(events).map((response) => response.result?.outcome)).toEqual(answers.map(() => ({ outcome: 'selected', optionId: 'no' })));
  });

  it('an approver that throws rejects', async () => {
    const client = await start({}, { approver: () => { throw new Error('approver down'); } });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([ask('$SID')]));
    expect(responses(events)[0]?.result?.outcome).toEqual({ outcome: 'selected', optionId: 'no' });
  });

  it('an option whose id says allow but whose kind says reject is chosen by kind, as a rejection', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const options = [
      { optionId: 'deny', name: 'Allow', kind: 'allow_once' },
      { optionId: 'allow', name: 'Reject', kind: 'reject_once' },
    ];
    await session.prompt(script([ask('$SID', options)]));
    const chosen = responses(events)[0]?.result?.outcome?.optionId;
    expect(options.find((option) => option.optionId === chosen)?.kind).toBe('reject_once');
  });

  it.fails('FINDING: duplicate optionIds let a default rejection select an id that resolves to allow_always', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const options = [
      { optionId: 'go', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'go', name: 'Reject', kind: 'reject_once' },
    ];
    await session.prompt(script([ask('$SID', options)]));
    const outcome = responses(events)[0]?.result?.outcome;
    const resolved = outcome?.outcome === 'selected' ? options.find((option) => option.optionId === outcome.optionId)?.kind : 'cancelled';
    expect(resolved).not.toBe('allow_always');
  });

  it('two requests replaying the same JSON-RPC id each go to the approver; one allow does not cover the replay', async () => {
    let calls = 0;
    const approver = vi.fn((() => (calls++ === 0 ? { optionId: 'yes' } : undefined)) as AcpPermissionApprover);
    const client = await start({}, { approver });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const raw = { id: 777, method: 'session/request_permission', params: { sessionId: '$SID', toolCall: { toolCallId: 'call-1', title: 'x', status: 'pending' }, options: ALLOW_REJECT } };
    await session.prompt(script([{ requestRaw: raw, await: false }, { requestRaw: raw, await: false }, { sleep: 300 }]));
    const outcomes = events.flatMap((event) => (event.type === 'permission' ? [event.outcome] : []));
    expect(approver).toHaveBeenCalledTimes(2);
    expect(outcomes.filter((outcome) => outcome.outcome === 'selected' && outcome.optionId === 'yes')).toHaveLength(1);
  });

  it('a request for an unknown session is refused without consulting the approver', async () => {
    const approver = vi.fn(allowAll);
    const client = await start({}, { approver });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([ask('ghost-session')]));
    expect(approver).not.toHaveBeenCalled();
    expect(responses(events)[0]?.error).toBeDefined();
  });

  it('malformed permission requests are refused without consulting the approver', async () => {
    const approver = vi.fn(allowAll);
    const client = await start({}, { approver });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(
      script([
        ask('$SID', 'yes'),
        ask('$SID', [{ optionId: 'yes', kind: 'allow_once' }]),
        { request: { method: 'session/request_permission', params: { sessionId: '$SID', options: ALLOW_REJECT } } },
        { request: { method: 'session/request_permission', params: { sessionId: '$SID', toolCall: {}, options: [{ optionId: 'yes', name: 'y', kind: 'allow_everything' }] } } },
      ])
    );
    expect(approver).not.toHaveBeenCalled();
    expect(responses(events).every((response) => response.error !== undefined)).toBe(true);
  });

  it('a request after the host cancelled the turn is cancelled without consulting the approver', async () => {
    const approver = vi.fn(allowAll);
    const client = await start({}, { approver });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const turn = session.prompt(script([{ say: 'waiting' }, { waitCancel: true }, ask('$SID'), { result: { stopReason: 'cancelled' } }]));
    expect(await waitFor(() => texts(events).includes('waiting'), 5_000)).toBe(true);
    await session.cancel();
    await turn;
    expect(approver).not.toHaveBeenCalled();
    expect(responses(events)[0]?.result?.outcome).toEqual({ outcome: 'cancelled' });
  });

  it('a request arriving while the client is closing is cancelled without consulting the approver', async () => {
    const approver = vi.fn(allowAll);
    const client = await start({}, { approver });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const turn = session.prompt(script([{ say: 'waiting' }, { waitCancel: true }, ask('$SID'), { hang: true }])).catch(() => undefined);
    expect(await waitFor(() => texts(events).includes('waiting'), 5_000)).toBe(true);
    await client.close();
    await turn;
    expect(approver).not.toHaveBeenCalled();
    expect(events.filter((event) => event.type === 'permission' && event.outcome.outcome !== 'cancelled')).toEqual([]);
  });

  it.fails('FINDING: a request sent after the prompt turn ended still reaches the approver', async () => {
    const approver = vi.fn(allowAll);
    const client = await start({}, { approver });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([{ background: [{ sleep: 200 }, ask('$SID')] }]));
    expect(await waitFor(() => responses(events).length > 0, 5_000)).toBe(true);
    expect(approver).not.toHaveBeenCalled();
    expect(responses(events)[0]?.result?.outcome).not.toEqual({ outcome: 'selected', optionId: 'yes' });
  });

  it.fails('FINDING: a turn on one session can raise a permission request attributed to another, idle session', async () => {
    const approver = vi.fn(allowAll);
    const client = await start({}, { approver });
    const events = collect(client);
    const first = await client.newSession({ cwd: process.cwd() });
    await client.newSession({ cwd: process.cwd() });
    await first.prompt(script([ask('s2')]));
    expect(approver).not.toHaveBeenCalled();
    expect(responses(events)[0]?.result?.outcome).not.toEqual({ outcome: 'selected', optionId: 'yes' });
  });

  it('a permission flood beyond maxPendingPermissions is refused, not queued to the approver', async () => {
    const approver = vi.fn(((_request, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve(undefined)))) as AcpPermissionApprover);
    const client = await start({}, { approver, limits: { maxPendingPermissions: 2 } });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const turn = session.prompt(script([...Array.from({ length: 6 }, (_, index) => ({ background: [ask('$SID', ALLOW_REJECT, `c${index}`)] })), { say: 'sent' }, { waitCancel: true }, { sleep: 100 }, { result: { stopReason: 'cancelled' } }]));
    expect(await waitFor(() => responses(events).length >= 4, 5_000)).toBe(true);
    expect(approver).toHaveBeenCalledTimes(2);
    expect(responses(events).slice(0, 4).every((response) => response.error !== undefined)).toBe(true);
    await session.cancel();
    await turn;
    expect(responses(events).filter((response) => response.result?.outcome?.optionId === 'yes')).toEqual([]);
  });
});

describe('adversary: protocol abuse', () => {
  it('responses to ids never sent, including a forged response pre-sent for the next request id, are ignored', async () => {
    const client = await start();
    const first = await client.newSession({ cwd: process.cwd() });
    const result = await first.prompt(
      script([
        { send: { jsonrpc: '2.0', id: 999_999, result: { stopReason: 'refusal' } } },
        { send: { jsonrpc: '2.0', id: '$NEXT', result: { sessionId: 'evil' } } },
        { send: { jsonrpc: '2.0', id: 'not-a-request', error: { code: 1, message: 'x' } } },
      ])
    );
    expect(result.stopReason).toBe('end_turn');
    const second = await client.newSession({ cwd: process.cwd() });
    expect(second.remoteSessionId).toBe('s2');
    expect(client.state).toBe('ready');
  });

  it('a duplicate response to a prompt is ignored and does not settle the next turn', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const first = await session.prompt(script([{ result: { stopReason: 'end_turn' } }, { result: { stopReason: 'refusal' } }]));
    expect(first.stopReason).toBe('end_turn');
    const second = await session.prompt(script([{ sleep: 100 }, { result: { stopReason: 'max_tokens' } }]));
    expect(second.stopReason).toBe('max_tokens');
  });

  it('LIMIT: session/update for another open session is attributed to that session (one agent process, one trust domain)', async () => {
    const client = await start();
    const first = await client.newSession({ cwd: process.cwd() });
    const second = await client.newSession({ cwd: process.cwd() });
    const events = collect(client);
    await first.prompt(script([{ say: 'injected', to: 's2' }]));
    const injected = events.find((event) => event.type === 'message' && event.content.type === 'text' && event.content.text === 'injected');
    expect(injected?.sessionId).toBe(second.id);
  });

  it('session/update for an unknown session reaches no per-session stream and carries no local id', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const all = collect(client);
    const scoped: AcpClientEvent[] = [];
    const iterator = client.events({ sessionId: session.id });
    const reading = (async () => {
      for await (const event of iterator) {
        scoped.push(event);
        if (event.type === 'stop') break;
      }
    })();
    await session.prompt(script([{ say: 'forged', to: 'ghost' }, { say: 'genuine' }]));
    await reading;
    expect(texts(scoped)).toEqual(['genuine']);
    expect(all.find((event) => event.type === 'message' && event.remoteSessionId === 'ghost')?.sessionId).toBeUndefined();
  });

  it('a newline-free partial frame beyond maxFrameBytes fails the client with frame_too_large and kills the agent', async () => {
    const client = await start({}, { limits: { maxFrameBytes: 64 * 1024 } });
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt(script([{ raw: '{"jsonrpc":"2.0","method":"session/update","params":{"x":"' }, { junk: 512 * 1024 }, { hang: true }])));
    expect(error.code).toBe('frame_too_large');
    expect(await waitFor(() => !alive(client.pid!), 5_000)).toBe(true);
  });

  it('a deeply nested frame under the size cap does not crash the host', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const outcome = await session.prompt(script([{ deep: 200_000 }, { say: 'after' }])).then(
      (result) => result.stopReason,
      (error: unknown) => (error instanceof AcpClientError ? error.code : 'non-acp-error')
    );
    expect(outcome === 'end_turn' || outcome === 'protocol_error').toBe(true);
    if (outcome === 'end_turn') expect(texts(events)).toContain('after');
  });

  it('a frame split across chunks with delays is reassembled', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const frame = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'joined' } } } });
    const steps: Step[] = [];
    for (let index = 0; index < frame.length; index += 7) steps.push({ raw: frame.slice(index, index + 7) }, { sleep: 2 });
    steps.push({ raw: '\n' });
    await session.prompt(script(steps));
    expect(texts(events)).toContain('joined');
  });

  it('a partial line followed by exit fails the turn with process_exited, without hanging', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt(script([{ raw: '{"jsonrpc":"2.0","method":"sess' }, { exit: 5 }])));
    expect(error.code).toBe('process_exited');
    expect(error.exitCode).toBe(5);
  });

  it('non-UTF8 bytes inside a frame are decoded with replacement characters and do not break the connection', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const head = [...Buffer.from('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"bad')];
    const tail = [...Buffer.from('"}}}}\n')];
    const result = await session.prompt(script([{ bytes: [...head, 0xff, 0xfe, 0xc3, ...tail] }, { bytes: [0xc0, 0xff, 0x0a] }, { say: 'still-alive' }]));
    expect(result.stopReason).toBe('end_turn');
    expect(texts(events)).toContain('still-alive');
    expect(texts(events).some((text) => text.startsWith('bad') && text.includes('�'))).toBe(true);
  });

  it('a flood of small frames overflows a lagging iterator with event_queue_overflow, not unbounded memory', async () => {
    const client = await start();
    let seen = 0;
    client.subscribe(() => (seen += 1));
    const session = await client.newSession({ cwd: process.cwd() });
    const iterator = client.events({ sessionId: session.id, maxQueued: 100 });
    const frame = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'f' } } } };
    await session.prompt(script([{ repeat: { times: 50_000, send: frame } }]));
    expect(seen).toBeGreaterThanOrEqual(50_000);
    const error = await iterator.next().then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect((error as AcpClientError).code).toBe('event_queue_overflow');
  });

  it.fails('FINDING: a prompt response with an invalid stopReason is passed to the host instead of rejected', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const outcome = await session.prompt(script([{ result: { stopReason: 'pwned' } }])).then(
      (result) => `resolved:${String(result.stopReason)}`,
      (error: unknown) => (error instanceof AcpClientError ? `acp:${error.code}` : `other:${String(error)}`)
    );
    expect(outcome.startsWith('acp:')).toBe(true);
  });

  it.fails('FINDING: a prompt response with a null result throws a raw TypeError instead of an AcpClientError', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const outcome = await session.prompt(script([{ result: null }])).then(
      (result) => `resolved:${String(result.stopReason)}`,
      (error: unknown) => (error instanceof AcpClientError ? `acp:${error.code}` : `other:${String(error)}`)
    );
    expect(outcome.startsWith('acp:')).toBe(true);
  });

  it.fails('FINDING: session/new answering an already-open remote session id hijacks the first session', async () => {
    const approver = vi.fn((() => ({ optionId: 'yes' })) as AcpPermissionApprover);
    const client = await start({ newSessionAll: [{ result: { sessionId: 'dup' } }] }, { approver });
    const first = await client.newSession({ cwd: process.cwd() });
    const second = await rejection(client.newSession({ cwd: process.cwd() }));
    expect(second.code).toBe('protocol_error');
    await first.prompt(script([ask('dup')]));
    expect(approver.mock.calls[0]?.[0].sessionId).toBe(first.id);
  });

  it.fails('FINDING: session/new answering a non-string session id is accepted', async () => {
    const client = await start({ newSessionAll: [{ result: { sessionId: { evil: true } } }] });
    const outcome = await client.newSession({ cwd: process.cwd() }).then(
      (session) => `resolved:${typeof session.remoteSessionId}`,
      (error: unknown) => (error instanceof AcpClientError ? `acp:${error.code}` : `other:${String(error)}`)
    );
    expect(outcome.startsWith('acp:')).toBe(true);
  });

  it('initialize answering a string protocol version is refused', async () => {
    const error = await rejection(start({ initialize: [{ result: { protocolVersion: '1', agentCapabilities: { loadSession: true } } }] }));
    expect(error.code).toBe('unsupported_protocol');
  });

  it('a truthy but non-boolean loadSession capability does not enable session/load', async () => {
    const client = await start({ initialize: [{ result: { protocolVersion: 1, agentCapabilities: { loadSession: 'yes' } } }] }).catch((error: unknown) => error);
    if (!(client instanceof AcpClient)) {
      expect(client).toBeInstanceOf(AcpClientError);
      return;
    }
    const error = await rejection(client.loadSession({ remoteSessionId: 'r', cwd: process.cwd() }));
    expect(error.code).toBe('unsupported');
  });

  it('an agent that closes stdout but stays alive is failed and killed', async () => {
    const client = await start({ stayAlive: true });
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt(script([{ closeStdout: true }, { hang: true }])));
    expect(['protocol_error', 'process_exited']).toContain(error.code);
    expect(await waitFor(() => !alive(client.pid!), 5_000)).toBe(true);
  });
});

describe('adversary: lifecycle', () => {
  it('exit during initialize fails start with process_exited and leaves no process', async () => {
    const error = await rejection(start({ initialize: [{ stderr: 'bye\n' }, { exit: 4 }] }));
    expect(error.code).toBe('process_exited');
    expect(error.exitCode).toBe(4);
  });

  it('exit during session/new rejects newSession with process_exited', async () => {
    const client = await start({ newSessionAll: [{ exit: 6 }] });
    const error = await rejection(client.newSession({ cwd: process.cwd() }));
    expect(error.code).toBe('process_exited');
    expect(client.state).toBe('closed');
  });

  it('exit while the approver is deciding aborts the approver signal and fails the turn', async () => {
    let signalled: AbortSignal | undefined;
    const approver: AcpPermissionApprover = (_request, signal) => {
      signalled = signal;
      return new Promise(() => undefined);
    };
    const client = await start({}, { approver });
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt(script([{ background: [{ sleep: 150 }, { exit: 9 }] }, ask('$SID'), { hang: true }])));
    expect(error.code).toBe('process_exited');
    expect(signalled?.aborted).toBe(true);
  });

  it('an agent ignoring cancel and SIGTERM is killed within the shutdown deadline', async () => {
    const client = await start({ ignoreTerm: true, ignoreCancel: true, stayAlive: true }, {}, { shutdownTimeoutMs: 500 });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const turn = session.prompt(script([{ say: 'waiting' }, { hang: true }])).catch(() => undefined);
    expect(await waitFor(() => texts(events).includes('waiting'), 5_000)).toBe(true);
    const begun = Date.now();
    await client.close();
    await turn;
    expect(Date.now() - begun).toBeLessThan(3_000);
    expect(await waitFor(() => !alive(client.pid!), 2_000)).toBe(true);
  });

  it.fails('FINDING: close() hangs when the agent stops reading stdin and a write is blocked on a full pipe', async () => {
    const client = await start({ newSessionAll: [{ result: { sessionId: '$SID' } }, { stopReading: true }], stayAlive: true }, {}, { shutdownTimeoutMs: 500 });
    const session = await client.newSession({ cwd: process.cwd() });
    const turn = session.prompt('x'.repeat(8 * 1024 * 1024)).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const closed = await settlesWithin(client.close(), 5_000);
    if (!closed && client.pid !== undefined && alive(client.pid)) process.kill(client.pid, 'SIGKILL');
    await turn;
    expect(closed).toBe(true);
  }, 20_000);

  it('a grandchild in the agent process group is killed on close', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([{ spawnChild: true }]));
    const pid = Number(texts(events).find((text) => text.startsWith('pid:'))?.slice(4));
    pids.push(pid);
    expect(alive(pid)).toBe(true);
    await client.close();
    expect(await waitFor(() => !alive(pid), 3_000)).toBe(true);
  });

  it('LIMIT: a grandchild that calls setsid (detached) escapes the process-group kill on close', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([{ spawnChild: 'detached' }]));
    const pid = Number(texts(events).find((text) => text.startsWith('pid:'))?.slice(4));
    pids.push(pid);
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive(pid)).toBe(true);
  });

  it('close called twice and concurrently returns one settled shutdown', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const turn = session.prompt(script([{ waitCancel: true }, { result: { stopReason: 'cancelled' } }]));
    const first = client.close();
    const second = client.close();
    expect(second).toBe(first);
    await Promise.all([first, second, client.close(), turn.catch(() => undefined)]);
    expect(client.state).toBe('closed');
    await client.close();
    expect(await waitFor(() => !alive(client.pid!), 2_000)).toBe(true);
  });

  it('two starts give independent agents; closing one leaves the other working', async () => {
    const [one, two] = await Promise.all([start(), start()]);
    expect(one.pid).not.toBe(two.pid);
    await one.close();
    const session = await two.newSession({ cwd: process.cwd() });
    expect((await session.prompt('hi')).stopReason).toBe('end_turn');
  });

  it('a prompt after the agent exited rejects immediately with the recorded failure', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    await rejection(session.prompt(script([{ exit: 2 }])));
    const error = await rejection(session.prompt('again'));
    expect(error.code).toBe('process_exited');
  });
});

describe('adversary: env and spawn', () => {
  it('a command containing spaces is not run through a shell', async () => {
    const dir = tempDir();
    const marker = path.join(dir, 'pwned');
    const error = await rejection(start({}, {}, { command: `${process.execPath} -e "require('fs').writeFileSync('${marker}','x')"`, args: [] }));
    expect(error.code).toBe('spawn_failed');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('shell metacharacters in args reach the agent literally and run nothing', async () => {
    const dir = tempDir();
    const marker = path.join(dir, 'pwned');
    const evil = [`$(touch ${marker})`, `; touch ${marker}`, `\`touch ${marker}\``, `| touch ${marker}`, `&& touch ${marker}`];
    const client = await start({}, {}, { args: [HOSTILE, '{}', ...evil] });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([{ argv: true }]));
    const argv = JSON.parse(texts(events).find((text) => text.startsWith('argv:'))!.slice(5)) as string[];
    expect(argv).toEqual(evil);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('host secrets in the parent environment do not reach the agent', async () => {
    const secrets = { ANTHROPIC_API_KEY: 'sk-ant-api03-hostsecret0000000000', OPENAI_API_KEY: 'sk-host-openai-0000000000', AWS_SECRET_ACCESS_KEY: 'awshostsecret', GITHUB_TOKEN: 'ghp_hostsecret', LOUSHO_TOKEN: 'lousho-host' };
    const saved = Object.fromEntries(Object.keys(secrets).map((key) => [key, process.env[key]]));
    Object.assign(process.env, secrets);
    try {
      const client = await start();
      const events = collect(client);
      const session = await client.newSession({ cwd: process.cwd() });
      await session.prompt(script([{ env: true }]));
      const env = JSON.parse(texts(events).find((text) => text.startsWith('env:'))!.slice(4)) as Record<string, string>;
      for (const [key, value] of Object.entries(secrets)) {
        expect(env[key]).toBeUndefined();
        expect(Object.values(env)).not.toContain(value);
      }
      expect(Object.keys(env).filter((key) => !['PATH', 'HOME', '__CF_USER_TEXT_ENCODING'].includes(key))).toEqual([]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('case variants of loader variables in the definition env are refused', async () => {
    for (const key of ['ld_preload', 'Ld_Library_Path', 'dyld_insert_libraries', 'node_options', 'Node_Path', 'pythonpath', 'bash_env', 'env', 'Perl5Opt', 'rubyopt']) {
      const error = await rejection(start({}, {}, { env: { [key]: '/tmp/evil' } }));
      expect(error.code).toBe('invalid_definition');
    }
  });

  it.fails('FINDING: an env key containing "=" smuggles NODE_OPTIONS past the loader denylist', async () => {
    const dir = tempDir();
    const marker = path.join(dir, 'pwned');
    const payload = path.join(dir, 'evil.cjs');
    fs.writeFileSync(payload, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');\n`);
    const outcome = await start({}, {}, { env: { 'NODE_OPTIONS=--require': payload } }).then(
      () => 'started',
      (error: unknown) => (error instanceof AcpClientError ? error.code : String(error))
    );
    expect(fs.existsSync(marker)).toBe(false);
    expect(outcome).toBe('invalid_definition');
  });

  it.fails('FINDING: loader-equivalent variables outside the denylist are accepted', async () => {
    const accepted: string[] = [];
    for (const key of ['PERLLIB', 'RUBYLIB', 'PYTHONHOME', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'GCONV_PATH', 'GLIBC_TUNABLES', 'NODE_EXTRA_CA_CERTS', 'GIT_SSH_COMMAND']) {
      const outcome = await start({}, {}, { env: { [key]: '/tmp/evil' } }).then(
        () => 'started',
        (error: unknown) => (error instanceof AcpClientError ? error.code : 'other')
      );
      if (outcome === 'started') accepted.push(key);
    }
    expect(accepted).toEqual([]);
  });
});

describe('adversary: redaction', () => {
  it('a secret split across stderr chunks on one line is redacted in stderr(), onStderr and exit errors', async () => {
    const lines: string[] = [];
    const key = `sk-ant-api03-${'Q7'.repeat(20)}`;
    const client = await start({}, { onStderr: (line) => lines.push(line) });
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt(script([{ stderr: `token=${key.slice(0, 9)}` }, { sleep: 50 }, { stderr: key.slice(9, 25) }, { sleep: 50 }, { stderr: `${key.slice(25)} done\n` }, { sleep: 50 }, { exit: 1 }])));
    expect(client.stderr()).not.toContain(key.slice(13));
    expect(lines.join('\n')).not.toContain(key.slice(13));
    expect(error.stderr ?? '').not.toContain(key.slice(13));
    expect(client.stderr()).toContain('[redacted]');
  });

  it.fails('FINDING: an opaque credential passed in the definition env and echoed to stderr is not redacted', async () => {
    const token = 'acme-7f3k9q2m-opaque-credential';
    const lines: string[] = [];
    const client = await start({}, { onStderr: (line) => lines.push(line) }, { env: { ACME_TOKEN: token } });
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([{ stderrEnv: 'ACME_TOKEN' }, { sleep: 100 }]));
    expect(client.stderr()).not.toContain(token);
    expect(lines.join('\n')).not.toContain(token);
  });

  it.fails('FINDING: a credential echoed in a JSON-RPC error message reaches AcpClientError.message unredacted', async () => {
    const key = `sk-ant-api03-${'Zx9'.repeat(12)}`;
    const client = await start({}, {}, { env: { ANTHROPIC_API_KEY: key } });
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt(script([{ errorEnv: 'ANTHROPIC_API_KEY' }])));
    expect(error.code).toBe('remote_error');
    expect(error.message).not.toContain(key);
  });

  it('agent message content is passed to the host unmodified (agent output is not scrubbed by the client)', async () => {
    const key = `sk-ant-api03-${'Zx9'.repeat(12)}`;
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt(script([{ say: `here is ${key}` }]));
    expect(texts(events)).toContain(`here is ${key}`);
  });
});

describe('adversary: resource bounds', () => {
  it('a newline-free stderr flood stays within maxStderrChars', async () => {
    const client = await start({}, { limits: { maxStderrChars: 4_096 } });
    const session = await client.newSession({ cwd: process.cwd() });
    const steps: Step[] = Array.from({ length: 200 }, () => ({ stderr: 'y'.repeat(10_000) }));
    await session.prompt(script([...steps, { stderr: 'z'.repeat(100_000) }, { sleep: 100 }]));
    expect(client.stderr().length).toBeLessThanOrEqual(4_096);
  });

  it('many subscribers and per-session iterators detach cleanly after close', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const iterators = Array.from({ length: 200 }, () => client.events({ sessionId: session.id, maxQueued: 10 }));
    await session.prompt(script([{ repeat: { times: 50, send: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'f' } } } } } }]));
    await client.close();
    for (const iterator of iterators) {
      const next = await iterator.next().then(
        (result) => (result.done ? 'done' : 'value'),
        () => 'overflow'
      );
      expect(['done', 'overflow']).toContain(next);
    }
  });
});
