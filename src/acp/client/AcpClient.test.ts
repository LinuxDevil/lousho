import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpClient } from './AcpClient';
import type { AcpAgentDefinition, AcpClientOptions, AcpRemoteSession } from './AcpClient';
import { AcpClientError } from './errors';
import type { AcpClientEvent } from './events';
import type { AcpPermissionRequest } from './permission';

const FAKE_AGENT = path.join(__dirname, '__fixtures__', 'fakeAgent.mjs');
const clients: AcpClient[] = [];
const pids: number[] = [];

function definition(mode = 'normal', overrides: Partial<AcpAgentDefinition> = {}): AcpAgentDefinition {
  return {
    id: 'fake',
    command: process.execPath,
    args: [FAKE_AGENT, mode],
    startupTimeoutMs: 10_000,
    requestTimeoutMs: 10_000,
    shutdownTimeoutMs: 2_000,
    ...overrides,
  };
}

async function start(mode = 'normal', options: AcpClientOptions = {}, overrides: Partial<AcpAgentDefinition> = {}): Promise<AcpClient> {
  const client = await AcpClient.start(definition(mode, overrides), options);
  clients.push(client);
  if (client.pid !== undefined) pids.push(client.pid);
  return client;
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

function texts(events: AcpClientEvent[], role = 'agent'): string[] {
  return events.flatMap((event) => (event.type === 'message' && event.role === role && event.content.type === 'text' ? [event.content.text] : []));
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

async function rejection(promise: Promise<unknown>): Promise<AcpClientError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(AcpClientError);
  return error as AcpClientError;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const pid of pids.splice(0)) {
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

describe('AcpClient connection', () => {
  it('initializes with the negotiated version and advertises no fs or terminal capability', async () => {
    const client = await start();
    expect(client.protocolVersion).toBe(1);
    expect(client.agentCapabilities.loadSession).toBe(true);
    expect(client.agentInfo).toEqual({ name: 'fake-agent', version: '0.0.1' });
    expect(client.stderr()).toContain('method initialize v1 caps={"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false');
  });

  it('answers inbound fs and terminal requests with method-not-found', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt('fs');
    expect(texts(events)).toEqual(['codes:-32601,-32601']);
  });

  it('refuses an agent that answers with an unsupported protocol version and stops it', async () => {
    const error = await rejection(AcpClient.start(definition('protocol-2')));
    expect(error.code).toBe('unsupported_protocol');
    expect(error.message).toContain('2');
  });

  it('times out a hanging initialize with a startup error and kills the agent', async () => {
    const started = Date.now();
    const error = await rejection(AcpClient.start(definition('hang-initialize', { startupTimeoutMs: 300 })));
    expect(error.code).toBe('startup_timeout');
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('times out a request with the request deadline', async () => {
    const client = await start('hang-new', {}, { requestTimeoutMs: 300 });
    const error = await rejection(client.newSession({ cwd: process.cwd() }));
    expect(error.code).toBe('request_timeout');
    expect(error.method).toBe('session/new');
  });

  it('reports a command that cannot be spawned', async () => {
    const error = await rejection(AcpClient.start(definition('normal', { command: path.join(__dirname, 'no-such-binary') })));
    expect(error.code).toBe('spawn_failed');
  });

  it('loads a session only when the agent advertises it, keeping replayed events tagged', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.loadSession({ remoteSessionId: 'remote-old', cwd: process.cwd() });
    expect(session.remoteSessionId).toBe('remote-old');
    expect(session.id).not.toBe('remote-old');
    expect(texts(events, 'user')).toEqual(['earlier question']);
    expect(events.every((event) => event.sessionId === session.id && event.remoteSessionId === 'remote-old')).toBe(true);

    const plain = await start('no-load');
    const error = await rejection(plain.loadSession({ remoteSessionId: 'remote-old', cwd: process.cwd() }));
    expect(error.code).toBe('unsupported');
    expect(plain.stderr()).not.toContain('session/load');
  });
});

describe('AcpClient events', () => {
  it('normalizes streamed updates in order with distinct local and remote ids and ends with the stop reason', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const result = await session.prompt('stream:40');
    expect(result).toEqual({ stopReason: 'end_turn', sessionId: session.id, remoteSessionId: session.remoteSessionId });
    expect(session.id).not.toBe(session.remoteSessionId);
    expect(texts(events)).toEqual(Array.from({ length: 40 }, (_, index) => `c${index}`));
    expect(events.slice(40).map((event) => event.type)).toEqual(['message', 'tool_call', 'tool_call_update', 'plan', 'update', 'stop']);
    expect(events.every((event) => event.sessionId === session.id && event.remoteSessionId === session.remoteSessionId)).toBe(true);
  });

  it('streams a session through the async iterator', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const iterator = client.events({ sessionId: session.id });
    await session.prompt('hello');
    const first = await iterator.next();
    const second = await iterator.next();
    await iterator.return?.();
    expect(first.value).toMatchObject({ type: 'message', content: { text: 'echo:hello' } });
    expect(second.value).toMatchObject({ type: 'stop', stopReason: 'end_turn' });
  });

  it('refuses a second prompt on a busy session', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const first = session.prompt('slow:300');
    const error = await rejection(session.prompt('hello'));
    expect(error.code).toBe('busy');
    await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' });
  });
});

describe('AcpClient permissions', () => {
  it('answers a permission request during a prompt without deadlock (REM-01)', async () => {
    const ref: { client?: AcpClient } = {};
    const requests: AcpPermissionRequest[] = [];
    let sideTurn = '';
    const client = await start('normal', {
      approver: async (request) => {
        requests.push(request);
        const other = await ref.client!.newSession({ cwd: process.cwd() });
        const turn = await other.prompt('ping');
        sideTurn = turn.stopReason;
        return { kind: 'allow_once' };
      },
    });
    ref.client = client;
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const result = await session.prompt('permission');
    expect(result.stopReason).toBe('end_turn');
    expect(sideTurn).toBe('end_turn');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ agentId: 'fake', sessionId: session.id, remoteSessionId: session.remoteSessionId, toolCall: { toolCallId: 'call-1' } });
    expect(texts(events).filter((text) => text.startsWith('outcome:'))).toEqual(['outcome:{"outcome":"selected","optionId":"yes"}']);
    expect(events).toContainEqual(expect.objectContaining({ type: 'permission', toolCallId: 'call-1', outcome: { outcome: 'selected', optionId: 'yes' } }));
  });

  it('rejects when no approver is configured', async () => {
    const client = await start();
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt('permission');
    expect(texts(events)).toContain('outcome:{"outcome":"selected","optionId":"no"}');
  });

  it('rejects when the approver throws', async () => {
    const client = await start('normal', {
      approver: () => {
        throw new Error('approver broke');
      },
    });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt('permission');
    expect(texts(events)).toContain('outcome:{"outcome":"selected","optionId":"no"}');
  });

  it('resolves a pending permission as cancelled when the prompt is cancelled (REM-03)', async () => {
    let seenSignal: AbortSignal | undefined;
    const ref: { session?: AcpRemoteSession } = {};
    const client = await start('normal', {
      approver: (_request, signal) => {
        seenSignal = signal;
        void ref.session!.cancel();
        return new Promise(() => {});
      },
    });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    ref.session = session;
    const result = await session.prompt('permission');
    expect(result.stopReason).toBe('cancelled');
    expect(seenSignal?.aborted).toBe(true);
    expect(texts(events)).toContain('outcome:{"outcome":"cancelled"}');
    expect(client.stderr()).toContain('method session/cancel');
  });

  it('bounds concurrent inbound permission requests', async () => {
    let calls = 0;
    const client = await start('normal', {
      approver: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { kind: 'allow_once' };
      },
      limits: { maxPendingPermissions: 1 },
    });
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt('permission-twice'));
    expect(error.code).toBe('remote_error');
    expect(calls).toBe(1);
  });
});

describe('AcpClient cancellation and close', () => {
  it('ends a waiting turn with the cancelled stop reason', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const events = collect(client);
    const turn = session.prompt('wait');
    await waitFor(() => texts(events).includes('waiting'), 5_000);
    await session.cancel();
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' });
  });

  it('cancels through the prompt signal', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const events = collect(client);
    const controller = new AbortController();
    const turn = session.prompt('wait', { signal: controller.signal });
    await waitFor(() => texts(events).includes('waiting'), 5_000);
    controller.abort();
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' });
  });

  it('kills the whole process tree of an agent that ignores cancel and SIGTERM within the grace limit (REM-03)', async () => {
    const client = await start('stubborn', {}, { shutdownTimeoutMs: 500 });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const turn = session.prompt('spawn-tree');
    const turnError = rejection(turn);
    await waitFor(() => texts(events).some((text) => text.startsWith('pid:')), 5_000);
    const grandchild = Number(texts(events).find((text) => text.startsWith('pid:'))!.slice(4));
    const agentPid = client.pid!;
    pids.push(grandchild);
    expect(alive(grandchild)).toBe(true);
    const started = Date.now();
    await client.close();
    const elapsed = Date.now() - started;
    expect((await turnError).code).toBe('closed');
    expect(client.stderr()).toContain('method session/cancel');
    expect(elapsed).toBeLessThan(500 + 1_500);
    expect(await waitFor(() => !alive(grandchild) && !alive(agentPid), 1_000)).toBe(true);
    expect(client.state).toBe('closed');
  });

  it('closes within the shutdown deadline when the agent stops reading its stdin', async () => {
    const client = await start('deaf', {}, { shutdownTimeoutMs: 500 });
    const session = await client.newSession({ cwd: process.cwd() });
    const agentPid = client.pid!;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const turnError = rejection(session.prompt('x'.repeat(4 * 1024 * 1024)));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const started = Date.now();
    const closed = await Promise.race([client.close().then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 4_000))]);
    expect(closed).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await turnError).code).toBe('closed');
    expect(await waitFor(() => !alive(agentPid), 1_000)).toBe(true);
  });

  it('keeps a timed-out turn busy until the agent answers it (turn_timeout)', async () => {
    const client = await start('stubborn', {}, { turnTimeoutMs: 200, shutdownTimeoutMs: 3_000 });
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt('wait'));
    expect(error.code).toBe('turn_timeout');
    expect(error.method).toBe('session/prompt');
    expect((await rejection(session.prompt('hello'))).code).toBe('busy');
    expect(await waitFor(() => client.stderr().includes('method session/cancel'), 2_000)).toBe(true);
    expect(count(client.stderr(), 'method session/prompt')).toBe(1);
    expect(client.state).toBe('ready');
  });

  it('stops an agent that does not end a timed-out turn within the grace period', async () => {
    const client = await start('stubborn', {}, { turnTimeoutMs: 200, shutdownTimeoutMs: 300 });
    const session = await client.newSession({ cwd: process.cwd() });
    const agentPid = client.pid!;
    expect((await rejection(session.prompt('wait'))).code).toBe('turn_timeout');
    expect(await waitFor(() => client.state === 'closed' && !alive(agentPid), 3_000)).toBe(true);
    expect((await rejection(session.prompt('hello'))).code).toBe('turn_timeout');
    expect(count(client.stderr(), 'method session/prompt')).toBe(1);
  });

  it('frees a timed-out session once the agent answers the cancel', async () => {
    const client = await start('normal', {}, { turnTimeoutMs: 200 });
    const session = await client.newSession({ cwd: process.cwd() });
    const events = collect(client);
    expect((await rejection(session.prompt('wait'))).code).toBe('turn_timeout');
    expect(await waitFor(() => events.some((event) => event.type === 'stop' && event.stopReason === 'cancelled'), 2_000)).toBe(true);
    await expect(session.prompt('hello')).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(client.state).toBe('ready');
  });

  it('closes a cooperative agent promptly', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    const events = collect(client);
    const turn = session.prompt('wait');
    await waitFor(() => texts(events).includes('waiting'), 5_000);
    const agentPid = client.pid!;
    await client.close();
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(await waitFor(() => !alive(agentPid), 1_000)).toBe(true);
    await client.close();
    expect((await rejection(session.prompt('again'))).code).toBe('closed');
  });
});

describe('AcpClient process failure', () => {
  it('settles startup with a clear error when the agent exits before initialize', async () => {
    const error = await rejection(AcpClient.start(definition('exit-before-initialize')));
    expect(error.code).toBe('process_exited');
    expect(error.exitCode).toBe(3);
    expect(error.method).toBe('initialize');
    expect(error.message).toContain("'fake'");
    expect(error.stderr).toContain('exiting before initialize');
  });

  it('settles a prompt once when the agent exits mid-prompt and never retries it (REM-02)', async () => {
    const client = await start();
    const session = await client.newSession({ cwd: process.cwd() });
    let settled = 0;
    const turn = session.prompt('exit-mid-prompt');
    turn.then(
      () => (settled += 1),
      () => (settled += 1)
    );
    const error = await rejection(turn);
    expect(error.code).toBe('process_exited');
    expect(error.method).toBe('session/prompt');
    expect(error.exitCode).toBe(7);
    expect(client.state).toBe('closed');
    const later = await rejection(session.prompt('hello'));
    expect(later.code).toBe('process_exited');
    expect((await rejection(client.newSession({ cwd: process.cwd() }))).code).toBe('process_exited');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(1);
    expect(count(client.stderr(), 'method session/prompt')).toBe(1);
  });

  it('settles a prompt and aborts the approver when the agent exits mid-approval', async () => {
    let approverSignal: AbortSignal | undefined;
    const client = await start('normal', {
      approver: (_request, signal) => {
        approverSignal = signal;
        return new Promise(() => {});
      },
    });
    const session = await client.newSession({ cwd: process.cwd() });
    const error = await rejection(session.prompt('exit-mid-approval'));
    expect(error.code).toBe('process_exited');
    expect(error.exitCode).toBe(9);
    expect(approverSignal?.aborted).toBe(true);
  });

  it('settles a prompt and aborts the approver when the agent exits while a detached grandchild holds its stdout', async () => {
    let approverSignal: AbortSignal | undefined;
    const client = await start('normal', {
      approver: (_request, signal) => {
        approverSignal = signal;
        return new Promise(() => {});
      },
    });
    const events = collect(client);
    const session = await client.newSession({ cwd: process.cwd() });
    const started = Date.now();
    const error = await rejection(session.prompt('orphan-stdout'));
    const orphan = Number(texts(events).find((text) => text.startsWith('orphan:'))!.slice(7));
    pids.push(orphan);
    expect(alive(orphan)).toBe(true);
    expect(error.code).toBe('process_exited');
    expect(error.exitCode).toBe(5);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(approverSignal?.aborted).toBe(true);
  });

  it('fails the connection on an oversized frame and stops the agent', async () => {
    const client = await start('normal', { limits: { maxFrameBytes: 64 * 1024 } });
    const session = await client.newSession({ cwd: process.cwd() });
    const agentPid = client.pid!;
    const error = await rejection(session.prompt('big-frame:200000'));
    expect(error.code).toBe('frame_too_large');
    expect(await waitFor(() => !alive(agentPid), 3_000)).toBe(true);
  });

  it('accepts a frame under the limit', async () => {
    const client = await start('normal', { limits: { maxFrameBytes: 64 * 1024 } });
    const session = await client.newSession({ cwd: process.cwd() });
    await expect(session.prompt('stream:2')).resolves.toMatchObject({ stopReason: 'end_turn' });
  });
});

describe('AcpClient stderr and environment (SEC-07)', () => {
  it('redacts secrets written to stderr', async () => {
    const lines: string[] = [];
    const client = await start('normal', { onStderr: (line) => lines.push(line) });
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt('stderr-secret');
    await waitFor(() => lines.some((line) => line.includes('token=')), 2_000);
    const all = `${client.stderr()}\n${lines.join('\n')}`;
    expect(all).not.toMatch(/sk-(a1){8}/);
    expect(all).not.toContain('abcdefghijklmnopqrstuvwxyz123456');
    expect(all).toContain('token=[redacted]');
  });

  it('bounds captured stderr', async () => {
    const client = await start('normal', { limits: { maxStderrChars: 4_096 } });
    const session = await client.newSession({ cwd: process.cwd() });
    await session.prompt('stderr-flood');
    expect(client.stderr().length).toBeLessThanOrEqual(4_096);
  });

  it('gives the agent only PATH, HOME and the explicit keys', async () => {
    process.env.LOUSHO_TEST_HOST_SECRET = 'host-secret';
    try {
      const client = await start('normal', {}, { env: { FAKE_FLAG: '1' } });
      const events = collect(client);
      const session = await client.newSession({ cwd: process.cwd() });
      await session.prompt('env');
      const keys = JSON.parse(texts(events)[0]!.slice(4)) as string[];
      expect(keys).toContain('FAKE_FLAG');
      expect(keys).toContain('PATH');
      expect(keys).not.toContain('LOUSHO_TEST_HOST_SECRET');
    } finally {
      delete process.env.LOUSHO_TEST_HOST_SECRET;
    }
  });

  it('refuses an injection key before spawning', async () => {
    const error = await rejection(AcpClient.start(definition('normal', { env: { NODE_OPTIONS: '--require /tmp/evil.js' } })));
    expect(error.code).toBe('invalid_definition');
    expect(error.message).toContain('NODE_OPTIONS');
  });
});
