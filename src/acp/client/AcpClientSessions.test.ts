import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { AcpClient, type AcpAgentDefinition } from './AcpClient';
import { AcpClientError } from './errors';
import type { AcpClientEvent } from './events';

const LOUSHO_AGENT = path.join(__dirname, '__fixtures__', 'loushoAgent.ts');
const FAKE_AGENT = path.join(__dirname, '__fixtures__', 'fakeAgent.mjs');
const TSX = createRequire(__filename).resolve('tsx');

let dirs: string[] = [];
let root: string;
let sessions: string;
const clients: AcpClient[] = [];
beforeEach(async () => {
  dirs = [await mkdtemp(path.join(tmpdir(), 'lousho-acpc-root-')), await mkdtemp(path.join(tmpdir(), 'lousho-acpc-data-'))];
  [root, sessions] = await Promise.all(dirs.map((dir) => realpath(dir)));
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const timeouts = { startupTimeoutMs: 30_000, requestTimeoutMs: 15_000, shutdownTimeoutMs: 3_000 };

async function lousho(): Promise<AcpClient> {
  const definition: AcpAgentDefinition = { id: 'lousho', command: process.execPath, args: ['--import', TSX, LOUSHO_AGENT, sessions, root], ...timeouts };
  const client = await AcpClient.start(definition);
  clients.push(client);
  return client;
}

async function fake(): Promise<AcpClient> {
  const client = await AcpClient.start({ id: 'fake', command: process.execPath, args: [FAKE_AGENT, 'normal'], ...timeouts });
  clients.push(client);
  return client;
}

function messages(events: AcpClientEvent[], sessionId: string): Array<[string, string]> {
  return events.flatMap((event): Array<[string, string]> =>
    event.type === 'message' && event.sessionId === sessionId && event.content.type === 'text' ? [[event.role, event.content.text]] : []);
}

test('REM-05 AcpClient lists, loads with replay, resumes, closes and deletes sessions on a real Lousho agent across restarts', async () => {
  const first = await lousho();
  expect(first.agentCapabilities).toMatchObject({ loadSession: true, sessionCapabilities: { close: {}, list: {}, resume: {}, delete: {} } });
  const opened = await first.newSession({ cwd: root });
  expect((await opened.prompt('Plan the release.')).stopReason).toBe('end_turn');
  await opened.close();
  await opened.close();
  await expect(opened.prompt('again')).rejects.toMatchObject({ code: 'closed' });
  await first.close();

  const second = await lousho();
  const page = await second.listSessions({ cwd: root });
  expect(page).toEqual({ sessions: [{ remoteSessionId: opened.remoteSessionId, cwd: root, title: 'Plan the release.', updatedAt: expect.any(String) }] });
  const events: AcpClientEvent[] = [];
  second.subscribe((event) => events.push(event));
  const loaded = await second.loadSession({ remoteSessionId: opened.remoteSessionId, cwd: root });
  expect(loaded.id).not.toBe(opened.id);
  expect(messages(events, loaded.id)).toEqual([['user', 'Plan the release.'], ['agent', 'First reply.']]);
  await expect(second.deleteSession(opened.remoteSessionId)).rejects.toMatchObject({ code: 'busy' });
  expect((await loaded.prompt('And the date?')).stopReason).toBe('end_turn');
  await loaded.close();
  await second.close();

  const third = await lousho();
  const resumed = await third.resumeSession({ remoteSessionId: opened.remoteSessionId, cwd: root });
  const replayed: AcpClientEvent[] = [];
  third.subscribe((event) => replayed.push(event));
  await resumed.close();
  expect(messages(replayed, resumed.id)).toEqual([]);
  await third.deleteSession(opened.remoteSessionId);
  expect(await third.listSessions()).toEqual({ sessions: [] });
  const missing = await third.resumeSession({ remoteSessionId: opened.remoteSessionId, cwd: root }).catch((error: unknown) => error);
  expect(missing).toBeInstanceOf(AcpClientError);
  expect(missing).toMatchObject({ code: 'remote_error', rpcCode: -32002 });
}, 60_000);

test('session methods the agent does not advertise are refused locally; close still ends the session here', async () => {
  const client = await fake();
  await expect(client.listSessions()).rejects.toMatchObject({ code: 'unsupported' });
  await expect(client.resumeSession({ remoteSessionId: 'x', cwd: root })).rejects.toMatchObject({ code: 'unsupported' });
  await expect(client.deleteSession('x')).rejects.toMatchObject({ code: 'unsupported' });
  const session = await client.newSession({ cwd: root });
  await session.close();
  await expect(session.prompt('echo:hi')).rejects.toMatchObject({ code: 'closed' });
  const again = await client.loadSession({ remoteSessionId: session.remoteSessionId, cwd: root }).catch((error: unknown) => error);
  expect(again).not.toMatchObject({ code: 'busy' });
});
