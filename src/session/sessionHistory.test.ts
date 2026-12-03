import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgent } from '../createAgent';
import { mockModel } from '../testing';
import { SqliteStore } from '../storage/sqlite';
import { fileStore } from '../storage/fileStore';
import { MIGRATIONS, migrate } from '../storage/sqlite/migrations';
import { loadDatabaseSync } from '../storage/sqlite/driver';
import { SDKError } from '../execution/errors';
import type { AgentEvent } from '../execution/agentEvents';
import { FileSessionStore, MemorySessionStore } from './sessionStore';
import {
  SESSION_HISTORY_SCHEMA_VERSION,
  isSessionHistoryStore,
  replaySession,
  type SessionEventInput,
  type SessionHistoryStore,
} from './sessionHistory';

const dirs: string[] = [];
const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lousho-history-'));
  dirs.push(dir);
  return dir;
}

interface Backend {
  name: string;
  open(location: string): SessionHistoryStore;
  location(): string;
  tearLast(location: string, id: string): void;
  corrupt(location: string, id: string): void;
}

function openSqlite(path: string): SessionHistoryStore {
  const store = new SqliteStore(path);
  closers.push(() => store.close());
  return store.sessions;
}

function rawDb(path: string): { exec(sql: string): void; close(): void } {
  const Database = loadDatabaseSync();
  return new Database(path);
}

const backends: Backend[] = [
  {
    name: 'FileSessionStore',
    open: (dir) => new FileSessionStore(dir),
    location: () => tempDir(),
    tearLast: (dir, id) => {
      appendFileSync(join(dir, `${id}.history`, 'events.ndjson'), '{"id":"torn","sessionId":"chat-1","seq');
    },
    corrupt: (dir, id) => writeFileSync(join(dir, `${id}.history`, 'meta.json'), '{"id": "chat-1", "sch'),
  },
  {
    name: 'SqliteStore',
    open: openSqlite,
    location: () => join(tempDir(), 'agent.db'),
    tearLast: (path, id) => {
      const db = rawDb(path);
      db.exec(`INSERT INTO session_events (session_id, sequence, event_id, payload) VALUES ('${id}', 99, 'torn', '{"id":"torn","seq')`);
      db.close();
    },
    corrupt: (path, id) => {
      const db = rawDb(path);
      db.exec(`UPDATE session_meta SET payload = '{"id": "chat-1", "sch' WHERE id = '${id}'`);
      db.close();
    },
  },
];

const ts = '2026-12-02T10:00:00.000Z';
const base = { runId: 'run-1', timestamp: ts, v: 1 as const };

function agentEvent(event: Record<string, unknown> & { type: AgentEvent['type'] }, seq: number): AgentEvent {
  return { ...base, seq, ...event } as unknown as AgentEvent;
}

function turn(): SessionEventInput[] {
  return [
    { id: 'e1', turnId: 't1', event: { type: 'user.message', content: 'list the files' } },
    { id: 'e2', turnId: 't1', event: agentEvent({ type: 'run.start', agentName: 'coder' }, 0) },
    { id: 'e3', turnId: 't1', event: agentEvent({ type: 'tool.start', toolCallId: 'call_1', toolName: 'ls', args: { path: '.' } }, 1) },
    {
      id: 'e4',
      turnId: 't1',
      event: agentEvent({ type: 'approval.requested', approvalId: 'ap-1', toolCallId: 'call_1', toolName: 'ls', args: { path: '.' } }, 2),
    },
    {
      id: 'e5',
      turnId: 't1',
      event: agentEvent({ type: 'permission.decision', toolCallId: 'call_1', toolName: 'ls', decision: 'ask', rule: 'default' }, 3),
    },
    { id: 'e6', turnId: 't1', event: agentEvent({ type: 'tool.done', toolCallId: 'call_1', toolName: 'ls', result: ['a.ts'], durationMs: 3 }, 4) },
    { id: 'e7', turnId: 't1', event: agentEvent({ type: 'text.delta', text: 'One ' }, 5) },
    { id: 'e8', turnId: 't1', event: agentEvent({ type: 'text.done', text: 'One file: a.ts' }, 6) },
  ];
}

describe.each(backends)('$name session history', (backend) => {
  it('restores metadata and the full event history in order after reopening from disk', async () => {
    const location = backend.location();
    const first = backend.open(location);
    await first.saveMetadata('chat-1', {
      owner: 'alice',
      parentId: 'chat-0',
      agent: { name: 'coder', version: '1.2.0' },
      cwd: '/work/repo',
      workspace: 'ws-1',
      model: 'openai/gpt-4.1-mini',
      mode: 'code',
      policyVersion: 'policy-3',
      title: 'Files',
    });
    await first.save('chat-1', [{ role: 'user', content: 'list the files' }]);
    const appended = await first.appendEvents('chat-1', turn());
    expect(appended.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const reopened = backend.open(location);
    const metadata = await reopened.loadMetadata('chat-1');
    expect(metadata).toMatchObject({
      id: 'chat-1',
      owner: 'alice',
      parentId: 'chat-0',
      agent: { name: 'coder', version: '1.2.0' },
      cwd: '/work/repo',
      workspace: 'ws-1',
      model: 'openai/gpt-4.1-mini',
      mode: 'code',
      policyVersion: 'policy-3',
      title: 'Files',
      status: 'active',
      lastSequence: 8,
      history: 'complete',
      schemaVersion: SESSION_HISTORY_SCHEMA_VERSION,
    });
    expect(typeof metadata?.createdAt).toBe('string');
    expect(typeof metadata?.updatedAt).toBe('string');
    const events = await reopened.readEvents('chat-1');
    expect(events.map((event) => event.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8']);
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(events[2]).toMatchObject({
      sessionId: 'chat-1',
      turnId: 't1',
      source: 'native',
      schemaVersion: SESSION_HISTORY_SCHEMA_VERSION,
      event: { type: 'tool.start', seq: 1, v: 1, toolCallId: 'call_1', args: { path: '.' } },
    });
    expect(await reopened.load('chat-1')).toEqual([{ role: 'user', content: 'list the files' }]);
  });

  it('reads from a replay cursor so a reader can dedupe by sequence', async () => {
    const store = backend.open(backend.location());
    await store.appendEvents('chat-1', turn());
    const after = await store.readEvents('chat-1', { afterSequence: 6 });
    expect(after.map((event) => event.sequence)).toEqual([7, 8]);
  });

  it('keeps the event history when the transcript is compacted', async () => {
    const store = backend.open(backend.location());
    const agent = createAgent({ provider: mockModel(['First answer.', 'Second answer.']) });
    const session = agent.session({ id: 'chat-1', store });
    await session.send('first question');
    await session.send('second question');
    await store.appendEvents('chat-1', turn());
    const before = await store.readEvents('chat-1');

    await session.compact({ strategy: { name: 'drop-all', compact: async (input) => ({ messages: input.messages.slice(-1), tokensBefore: 10, tokensAfter: 1, prunedToolCallIds: [] }) } });

    expect(await store.load('chat-1')).toHaveLength(1);
    expect(await store.readEvents('chat-1')).toEqual(before);
    expect((await store.loadMetadata('chat-1'))?.lastSequence).toBe(8);
  });

  it('recovers a torn last record without losing earlier events', async () => {
    const location = backend.location();
    const store = backend.open(location);
    await store.appendEvents('chat-1', turn());
    backend.tearLast(location, 'chat-1');

    const reopened = backend.open(location);
    expect((await reopened.readEvents('chat-1')).map((event) => event.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8']);
    const next = await reopened.appendEvents('chat-1', [{ id: 'e9', event: { type: 'user.message', content: 'thanks' } }]);
    expect(next[0].sequence).toBe(9);
    expect((await reopened.readEvents('chat-1')).map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('treats a duplicate event id as a no-op', async () => {
    const store = backend.open(backend.location());
    await store.appendEvents('chat-1', turn());
    const again = await store.appendEvents('chat-1', [
      { id: 'e3', event: { type: 'user.message', content: 'different' } },
      { id: 'e9', event: { type: 'user.message', content: 'new' } },
      { id: 'e9', event: { type: 'user.message', content: 'twice' } },
    ]);
    expect(again.map((event) => [event.id, event.sequence])).toEqual([
      ['e3', 3],
      ['e9', 9],
      ['e9', 9],
    ]);
    const events = await store.readEvents('chat-1');
    expect(events).toHaveLength(9);
    expect(events[2].event.type).toBe('tool.start');
    expect(events[8].event).toEqual({ type: 'user.message', content: 'new' });
  });

  it('loads a legacy Message[] session and marks it as having no event history', async () => {
    const store = backend.open(backend.location());
    await store.save('old-chat', [
      { role: 'system', content: 'You are a secret system prompt.' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello', toolCalls: [{ id: 'call_9', type: 'function', function: { name: 'ls', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'call_9', toolName: 'ls', content: '[]' },
      { role: 'assistant', content: 'done' },
    ]);
    expect(await store.load('old-chat')).toHaveLength(5);
    expect(await store.loadMetadata('old-chat')).toMatchObject({ id: 'old-chat', history: 'none', lastSequence: 0, status: 'active' });
    expect(await store.readEvents('old-chat')).toEqual([]);

    const replay = await replaySession(store, 'old-chat');
    expect(replay?.history).toBe('none');
    expect(replay?.items.map((item) => [item.kind, item.kind === 'user' ? item.content : item.kind === 'agent' ? item.text : '']))
      .toEqual([
        ['user', 'hi'],
        ['agent', 'hello'],
        ['agent', 'done'],
      ]);

    await store.appendEvents('old-chat', [{ id: 'n1', event: { type: 'user.message', content: 'again' } }]);
    expect((await store.loadMetadata('old-chat'))?.history).toBe('partial');
  });

  it('lists only the sessions of the given owner, a page at a time', async () => {
    const store = backend.open(backend.location());
    for (const id of ['a-1', 'a-2', 'a-3']) await store.saveMetadata(id, { owner: 'alice', title: id });
    await store.saveMetadata('b-1', { owner: 'bob', title: 'bob secret' });
    await store.saveMetadata('n-1', { title: 'nobody' });

    const first = await store.list({ owner: 'alice', limit: 2 });
    expect(first.sessions).toHaveLength(2);
    expect(first.nextCursor).toBeTypeOf('string');
    const second = await store.list({ owner: 'alice', limit: 2, cursor: first.nextCursor });
    expect(second.nextCursor).toBeUndefined();
    const ids = [...first.sessions, ...second.sessions].map((meta) => meta.id).sort();
    expect(ids).toEqual(['a-1', 'a-2', 'a-3']);
    expect(JSON.stringify([first, second])).not.toContain('bob');
    expect((await store.list({ owner: 'bob' })).sessions.map((meta) => meta.id)).toEqual(['b-1']);
    expect((await store.list()).sessions.map((meta) => meta.id)).toEqual(['n-1']);
  });

  it('refuses to change the owner of a session', async () => {
    const store = backend.open(backend.location());
    await store.saveMetadata('chat-1', { owner: 'alice' });
    await expect(store.saveMetadata('chat-1', { owner: 'bob' })).rejects.toMatchObject({ code: 'LOUSHO_SESSION_FORBIDDEN' });
    expect((await store.saveMetadata('chat-1', { status: 'closed' })).owner).toBe('alice');
  });

  it('delete() removes the transcript, metadata and history', async () => {
    const location = backend.location();
    const store = backend.open(location);
    await store.saveMetadata('chat-1', { owner: 'alice' });
    await store.save('chat-1', [{ role: 'user', content: 'hi' }]);
    await store.appendEvents('chat-1', turn());
    await store.delete('chat-1');

    const reopened = backend.open(location);
    expect(await reopened.load('chat-1')).toBeUndefined();
    expect(await reopened.loadMetadata('chat-1')).toBeUndefined();
    expect(await reopened.readEvents('chat-1')).toEqual([]);
    expect((await reopened.list({ owner: 'alice' })).sessions).toEqual([]);
    expect(await replaySession(reopened, 'chat-1')).toBeUndefined();
  });

  it('reports corrupted metadata as a typed error', async () => {
    const location = backend.location();
    const store = backend.open(location);
    await store.saveMetadata('chat-1', { owner: 'alice' });
    backend.corrupt(location, 'chat-1');

    const reopened = backend.open(location);
    const error = await reopened.loadMetadata('chat-1').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SDKError);
    expect(error).toMatchObject({ code: 'LOUSHO_SESSION_FILE_CORRUPT' });
    expect((error as Error).message).not.toContain('Unexpected');
    expect((await reopened.list({ owner: 'alice' })).sessions).toEqual([]);
  });

  it('scrubs secrets from event payloads and metadata before persisting them', async () => {
    const location = backend.location();
    const store = backend.open(location);
    const key = 'sk-proj-abcdefghijklmnop1234567890';
    await store.saveMetadata('chat-1', { title: `use ${key}` });
    await store.appendEvents('chat-1', [
      { id: 'e1', event: { type: 'user.message', content: [{ type: 'text', text: `my key is ${key}` }] } },
      { id: 'e2', event: agentEvent({ type: 'tool.start', toolCallId: 'c', toolName: 'fetch', args: { headers: { authorization: `Bearer ${key}` } } }, 0) },
    ]);
    const reopened = backend.open(location);
    const stored = JSON.stringify([await reopened.loadMetadata('chat-1'), await reopened.readEvents('chat-1')]);
    expect(stored).not.toContain(key);
    expect(stored).toContain('[redacted]');
  });

  it('scrubs secrets from object keys too', async () => {
    const location = backend.location();
    const store = backend.open(location);
    const key = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    await store.appendEvents('chat-1', [{ id: 'e1', event: agentEvent({ type: 'tool.start', toolCallId: 'c', toolName: 'env', args: { [key]: 'value' } }, 0) }]);
    expect(JSON.stringify(await backend.open(location).readEvents('chat-1'))).not.toContain(key);
  });

  it('never scrubs an owner or parent id and refuses secret-shaped ones', async () => {
    const store = backend.open(backend.location());
    const secretOwner = 'sk-proj-aaaaaaaaaaaaaaaaaaaa1111';
    await expect(store.saveMetadata('chat-1', { owner: secretOwner })).rejects.toMatchObject({ code: 'LOUSHO_CONFIG_INVALID' });
    await expect(store.saveMetadata('chat-1', { parentId: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' })).rejects.toMatchObject({ code: 'LOUSHO_CONFIG_INVALID' });
    expect(await store.loadMetadata('chat-1')).toBeUndefined();

    await store.saveMetadata('chat-1', { owner: 'alice' });
    await store.saveMetadata('chat-2', { owner: 'bob' });
    expect((await store.list({ owner: '[redacted]' })).sessions).toEqual([]);
    expect((await store.list({ owner: secretOwner })).sessions).toEqual([]);
    await expect(store.saveMetadata('chat-1', { owner: secretOwner })).rejects.toMatchObject({ code: 'LOUSHO_CONFIG_INVALID' });
    expect((await store.loadMetadata('chat-1'))?.owner).toBe('alice');
  });

  it('session.clear() drops the transcript but keeps the owner, metadata and event history', async () => {
    const store = backend.open(backend.location());
    await store.saveMetadata('chat-1', { owner: 'alice', title: 'kept', workspace: 'ws-1' });
    const session = createAgent({ provider: mockModel(['Answer.']) }).session({ id: 'chat-1', store });
    await session.send('question');
    await store.appendEvents('chat-1', turn());

    await session.clear();

    expect((await store.load('chat-1')) ?? []).toEqual([]);
    expect(await store.loadMetadata('chat-1')).toMatchObject({ owner: 'alice', title: 'kept', workspace: 'ws-1', lastSequence: 8, history: 'complete' });
    expect(await store.readEvents('chat-1')).toHaveLength(8);
    expect((await store.list({ owner: 'alice' })).sessions.map((meta) => meta.id)).toEqual(['chat-1']);
  });

  it('replays user and agent messages and completed tools, skipping approvals, permissions and live requests', async () => {
    const store = backend.open(backend.location());
    await store.appendEvents('chat-1', [
      ...turn(),
      { id: 'e9', turnId: 't2', event: agentEvent({ type: 'tool.start', toolCallId: 'call_2', toolName: 'rm', args: {} }, 7) },
      { id: 'e10', turnId: 't2', event: agentEvent({ type: 'approval.requested', approvalId: 'ap-2', toolCallId: 'call_2', toolName: 'rm', args: {} }, 8) },
    ]);
    const replay = await replaySession(store, 'chat-1');
    expect(replay?.history).toBe('complete');
    expect(replay?.items).toEqual([
      { kind: 'user', eventId: 'e1', sequence: 1, turnId: 't1', content: 'list the files' },
      {
        kind: 'tool',
        eventId: 'e6',
        sequence: 6,
        turnId: 't1',
        toolCallId: 'call_1',
        toolName: 'ls',
        args: { path: '.' },
        status: 'completed',
        result: ['a.ts'],
      },
      { kind: 'agent', eventId: 'e8', sequence: 8, turnId: 't1', text: 'One file: a.ts' },
    ]);
    const tail = await replaySession(store, 'chat-1', { afterSequence: 6 });
    expect(tail?.items.map((item) => item.eventId)).toEqual(['e8']);
  });
});

describe('MemorySessionStore', () => {
  it('stays a process-lifetime transcript store without durable history', () => {
    expect(isSessionHistoryStore(new MemorySessionStore())).toBe(false);
    expect(isSessionHistoryStore(new FileSessionStore(tempDir()))).toBe(true);
  });
});

describe('FileSessionStore history layout', () => {
  const single = (id: string): SessionEventInput[] => [{ id, event: { type: 'user.message', content: id } }];

  it('gives concurrent appends on one store unique sequences 1..N', async () => {
    const store = new FileSessionStore(tempDir());
    const results = await Promise.all(Array.from({ length: 20 }, (_, index) => store.appendEvents('chat-1', single(`c${index}`))));
    const sequences = results.map(([event]) => event.sequence).sort((a, b) => a - b);
    expect(sequences).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect((await store.readEvents('chat-1')).map((event) => event.sequence)).toEqual(sequences);
    expect((await store.loadMetadata('chat-1'))?.lastSequence).toBe(20);
  });

  it('gives concurrent appends from two store instances on one directory unique sequences', async () => {
    const dir = tempDir();
    const stores = [new FileSessionStore(dir), new FileSessionStore(dir)];
    await Promise.all(Array.from({ length: 20 }, (_, index) => stores[index % 2].appendEvents('chat-1', single(`c${index}`))));
    const events = await new FileSessionStore(dir).readEvents('chat-1');
    expect(events.map((event) => event.sequence)).toEqual(Array.from({ length: 20 }, (_, index) => index + 1));
    expect(new Set(events.map((event) => event.id)).size).toBe(20);
  });

  it('rebuilds metadata from the event log when meta.json is missing', async () => {
    const dir = tempDir();
    const store = new FileSessionStore(dir);
    await store.appendEvents('chat-1', turn());
    rmSync(join(dir, 'chat-1.history', 'meta.json'));

    const metadata = await store.loadMetadata('chat-1');
    const events = await store.readEvents('chat-1');
    expect(metadata).toMatchObject({ id: 'chat-1', lastSequence: 8, history: 'complete', createdAt: events[0].timestamp, updatedAt: events[7].timestamp, status: 'active' });
    expect(metadata?.owner).toBeUndefined();
  });

  it('keeps a complete last record that lost only its trailing newline', async () => {
    const dir = tempDir();
    const store = new FileSessionStore(dir);
    await store.appendEvents('chat-1', turn());
    const file = join(dir, 'chat-1.history', 'events.ndjson');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/\n$/, ''));

    expect(await store.readEvents('chat-1')).toHaveLength(8);
    const [next] = await store.appendEvents('chat-1', single('e9'));
    expect(next.sequence).toBe(9);
    expect((await store.readEvents('chat-1')).map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
  });

  it('lists the same lastSequence that loadMetadata reports', async () => {
    const dir = tempDir();
    const store = new FileSessionStore(dir);
    await store.saveMetadata('chat-1', { owner: 'alice' });
    await store.appendEvents('chat-1', turn());
    const metaFile = join(dir, 'chat-1.history', 'meta.json');
    writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(readFileSync(metaFile, 'utf8')), lastSequence: 2 }));

    expect((await store.loadMetadata('chat-1'))?.lastSequence).toBe(8);
    expect((await store.list({ owner: 'alice' })).sessions[0].lastSequence).toBe(8);
  });

  it('keeps history out of the transcript files', async () => {
    const dir = tempDir();
    const store = new FileSessionStore(dir);
    await store.save('chat-1', [{ role: 'user', content: 'hi' }]);
    await store.appendEvents('chat-1', turn());
    expect(readdirSync(dir).filter((name) => name.endsWith('.json'))).toEqual(['chat-1.json']);
  });

  it('reports a corrupt event in the middle of the log as a typed error', async () => {
    const dir = tempDir();
    const store = new FileSessionStore(dir);
    await store.appendEvents('chat-1', turn());
    const file = join(dir, 'chat-1.history', 'events.ndjson');
    const lines = readFileSync(file, 'utf8').split('\n');
    lines[2] = '{"broken';
    writeFileSync(file, lines.join('\n'));
    await expect(store.readEvents('chat-1')).rejects.toMatchObject({ code: 'LOUSHO_SESSION_FILE_CORRUPT' });
  });
});

describe('SqliteStore session history migration', () => {
  it('migrates a database written before session history and keeps its transcripts', async () => {
    const path = join(tempDir(), 'old.db');
    const Database = loadDatabaseSync();
    const db = new Database(path);
    migrate(db, MIGRATIONS.slice(0, 7));
    db.prepare('INSERT INTO sessions (id, payload, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
      'legacy',
      JSON.stringify([{ role: 'user', content: 'hi' }]),
      1,
      1
    );
    db.close();

    const store = openSqlite(path);
    expect(await store.load('legacy')).toEqual([{ role: 'user', content: 'hi' }]);
    expect(await store.loadMetadata('legacy')).toMatchObject({ history: 'none', lastSequence: 0 });
    const check = new Database(path);
    expect(Number(check.prepare('PRAGMA user_version').get()?.user_version)).toBe(MIGRATIONS.length);
    check.close();
    expect(MIGRATIONS.length).toBeGreaterThan(7);
  });
});

describe('pruning session history', () => {
  it('fileStore().prune() removes the history of stale sessions and keeps fresh ones', async () => {
    const root = tempDir();
    const store = fileStore(root);
    const sessions = store.sessions as FileSessionStore;
    await sessions.save('old', [{ role: 'user', content: 'hi' }]);
    await sessions.appendEvents('old', turn());
    await sessions.appendEvents('fresh', turn());
    const past = new Date(Date.now() - 60_000);
    for (const file of ['old.json', 'old.history/meta.json', 'old.history/events.ndjson']) utimesSync(join(root, 'sessions', file), past, past);

    await store.prune({ olderThanMs: 30_000 });

    expect(await sessions.loadMetadata('old')).toBeUndefined();
    expect(await sessions.readEvents('old')).toEqual([]);
    expect(await sessions.readEvents('fresh')).toHaveLength(8);
  });

  it('SqliteStore.prune() removes the history of stale sessions and keeps fresh ones', async () => {
    const path = join(tempDir(), 'agent.db');
    const store = new SqliteStore(path);
    closers.push(() => store.close());
    await store.sessions.appendEvents('old', turn());
    await store.sessions.appendEvents('fresh', turn());
    const db = rawDb(path);
    db.exec("UPDATE session_meta SET updated_at = 1 WHERE id = 'old'");
    db.close();

    store.prune({ olderThanMs: 30_000 });

    expect(await store.sessions.loadMetadata('old')).toBeUndefined();
    expect(await store.sessions.readEvents('old')).toEqual([]);
    expect(await store.sessions.readEvents('fresh')).toHaveLength(8);
  });
});
