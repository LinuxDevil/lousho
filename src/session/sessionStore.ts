/**
 * Session stores: where a session's transcript lives between
 * `send()` calls (and, for `FileSessionStore`, between processes).
 */

import { mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Message } from '../providers/llm';
import { SDKError } from '../execution/errors';
import { assertSessionId } from './sessionId';
import { findLegacyFile, removeLegacyFile } from '../storage/fileNames';
import { fileNameOf, legacyNamesOf, readTextFile, syncDirectory, writeFileAtomic } from '../storage/atomicFile';
import { withFileLock } from '../storage/fileLock';
import { decodeBytes, encodeBytes } from '../storage/jsonBytes';
import {
  corruptHistory,
  legacyMetadata,
  mergeMetadata,
  parseEventRecord,
  parseMetadata,
  pageOf,
  planAppend,
  type SessionEvent,
  type SessionEventInput,
  type SessionHistoryStore,
  type SessionListOptions,
  type SessionListPage,
  type SessionMetadata,
  type SessionMetadataInput,
  type SessionReadEventsOptions,
} from './sessionHistory';

/**
 * The revision of a transcript, for {@link SessionStore.saveIf}: an opaque string that changes whenever
 * the transcript does (today its JSON, bytes as `$bytes`, as stores save it). A missing transcript has the revision
 * of an empty one. Compare revisions only for equality.
 *
 * @example
 * ```ts
 * const saved = await store.saveIf('chat-1', transcriptRevision(await store.load('chat-1')), next);
 * ```
 */
export function transcriptRevision(messages: readonly Message[] | undefined): string {
  return JSON.stringify(messages ?? [], encodeBytes);
}

/**
 * Persistence for session transcripts. A transcript is the conversation
 * without the system prompt (the agent supplies that on every run).
 *
 * @example
 * ```ts
 * const store: SessionStore = new MemorySessionStore();
 * await store.save('chat-1', [{ role: 'user', content: 'hi' }]);
 * const messages = await store.load('chat-1');
 * ```
 */
export interface SessionStore {
  /** The saved transcript, or `undefined` when the id was never saved. */
  load(id: string): Promise<Message[] | undefined>;
  /** Replace the transcript saved under `id`. */
  save(id: string, messages: readonly Message[]): Promise<void>;
  /** Remove the transcript saved under `id`; a missing id is not an error. */
  delete(id: string): Promise<void>;
  /**
   * Optional compare-and-swap: atomically replace the transcript saved under `id` with `messages` only
   * if the saved one still has `expectedRevision` ({@link transcriptRevision}; a missing transcript counts as empty).
   * Resolves `false`, saving nothing, when another writer changed it first. A session commits each turn through it,
   * so two processes (or two store objects over the same data) finishing a turn at once cannot both commit: the
   * loser fails with `LOUSHO_SESSION_BUSY`. Without it a session falls back to a load, compare and save, which
   * a writer in another process can still slip between.
   */
  saveIf?(id: string, expectedRevision: string, messages: readonly Message[]): Promise<boolean>;
}

export { assertSessionId };

/**
 * In-memory store: the default. Transcripts live as long as the process
 * (and this store instance).
 *
 * @example
 * ```ts
 * const store = new MemorySessionStore();
 * const session = agent.session({ store });
 * ```
 */
export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, Message[]>();

  async load(id: string): Promise<Message[] | undefined> {
    assertSessionId(id);
    const saved = this.sessions.get(id);
    return saved && structuredClone(saved);
  }

  async save(id: string, messages: readonly Message[]): Promise<void> {
    assertSessionId(id);
    this.sessions.set(id, structuredClone([...messages]));
  }

  async delete(id: string): Promise<void> {
    assertSessionId(id);
    this.sessions.delete(id);
  }

  async saveIf(id: string, expectedRevision: string, messages: readonly Message[]): Promise<boolean> {
    assertSessionId(id);
    if (transcriptRevision(this.sessions.get(id)) !== expectedRevision) return false;
    this.sessions.set(id, structuredClone([...messages]));
    return true;
  }
}

export const HISTORY_SUFFIX = '.history';

interface EventLog {
  events: SessionEvent[];
  text: string;
  cleanBytes: number;
  missingNewline: boolean;
}

function historyPaths(dir: string, name: string): { dir: string; meta: string; events: string; lock: string } {
  const historyDir = join(dir, `${name}${HISTORY_SUFFIX}`);
  return { dir: historyDir, meta: join(historyDir, 'meta.json'), events: join(historyDir, 'events.ndjson'), lock: join(historyDir, 'lock') };
}

async function readEventLog(file: string, id: string): Promise<EventLog> {
  const text = (await readTextFile(file)) ?? '';
  const lines = text.split('\n');
  const complete = lines.slice(0, -1);
  const tail = lines[lines.length - 1];
  const events: SessionEvent[] = [];
  let cleanBytes = 0;
  for (const [index, line] of complete.entries()) {
    const event = parseEventRecord(line, decodeBytes);
    if (!event) {
      if (index === complete.length - 1) return { events, text, cleanBytes, missingNewline: false };
      throw corruptHistory(id, 'event history');
    }
    events.push(event);
    cleanBytes += Buffer.byteLength(line) + 1;
  }
  const last = parseEventRecord(tail, decodeBytes);
  if (last && last.sequence === (events[events.length - 1]?.sequence ?? 0) + 1) {
    events.push(last);
    return { events, text, cleanBytes: cleanBytes + Buffer.byteLength(tail), missingNewline: true };
  }
  return { events, text, cleanBytes, missingNewline: false };
}

async function appendEventLines(file: string, log: EventLog, events: readonly SessionEvent[]): Promise<void> {
  const torn = Buffer.byteLength(log.text) !== log.cleanBytes;
  if (events.length === 0 && !torn) return;
  const created = log.text === '';
  const handle = await open(file, 'a');
  try {
    if (torn) await handle.truncate(log.cleanBytes);
    await handle.appendFile(`${log.missingNewline ? '\n' : ''}${events.map((event) => `${JSON.stringify(event, encodeBytes)}\n`).join('')}`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (created) await syncDirectory(dirname(file));
}

async function readMetaFile(file: string, id: string): Promise<SessionMetadata | undefined> {
  const raw = await readTextFile(file);
  return raw === undefined ? undefined : parseMetadata(id, raw, decodeBytes);
}

async function writeMetaFile(file: string, metadata: SessionMetadata): Promise<void> {
  await writeFileAtomic(file, JSON.stringify(metadata, encodeBytes));
}

async function ensureHistoryDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

async function listMetaFiles(dir: string): Promise<SessionMetadata[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found = await Promise.all(
    names
      .filter((name) => name.endsWith(HISTORY_SUFFIX))
      .map(async (name) => {
        const raw = await readTextFile(join(dir, name, 'meta.json')).catch(() => undefined);
        if (raw === undefined) return undefined;
        try {
          const parsed = JSON.parse(raw, decodeBytes) as { id?: unknown };
          return typeof parsed?.id === 'string' && `${fileNameOf(parsed.id)}${HISTORY_SUFFIX}` === name ? parseMetadata(parsed.id, raw, decodeBytes) : undefined;
        } catch {
          return undefined;
        }
      })
  );
  return found.filter((metadata): metadata is SessionMetadata => metadata !== undefined);
}

/** Options of {@link FileSessionStore}. */
export interface FileSessionStoreOptions {
  /**
   * How old (ms) a `saveIf` lock file is when it counts as left by a crashed writer and is taken over (default
   * 10 000). A live writer holds it only while it reads and writes one transcript.
   */
  staleLockMs?: number;
}

/** How long (ms) `FileSessionStore.saveIf` waits for another writer's lock before failing with `LOUSHO_STORAGE_BUSY`. */
const LOCK_WAIT_MS = 5_000;

/**
 * One JSON file per session (`<dir>/<id>.json`), written atomically (temp
 * file + rename) so a crash never leaves a half-written transcript. The
 * directory is created on first save. Each uppercase letter of the id is
 * written as `^` and the lowercase letter (`Alice` -> `^alice.json`), so ids
 * that differ only in case get different files on Windows and macOS too.
 *
 * @example
 * ```ts
 * const store = new FileSessionStore('./.lousho/sessions');
 * const session = agent.session({ id: 'user-42', store });
 * ```
 */
export class FileSessionStore implements SessionHistoryStore {
  private readonly dir: string;
  private readonly staleLockMs: number;

  constructor(dir: string, options: FileSessionStoreOptions = {}) {
    this.dir = resolve(dir);
    this.staleLockMs = options.staleLockMs ?? 10_000;
  }

  private fileFor(id: string): string {
    assertSessionId(id);
    return join(this.dir, `${fileNameOf(id)}.json`);
  }

  async load(id: string): Promise<Message[] | undefined> {
    let file = this.fileFor(id);
    let raw = await readTextFile(file);
    if (raw === undefined) {
      const legacy = await findLegacyFile(this.dir, fileNameOf(id), legacyNamesOf(id));
      if (legacy === undefined) return undefined;
      file = legacy;
      raw = await readTextFile(file);
      if (raw === undefined) return undefined;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw, decodeBytes);
    } catch (error) {
      throw new SDKError(`Session file ${file} is corrupt: it is not valid JSON (a write cut short?).`, 'LOUSHO_SESSION_FILE_CORRUPT', { cause: error });
    }
    if (!Array.isArray(parsed)) {
      throw new SDKError(`Session file ${file} is corrupt: expected a JSON array of messages.`, 'LOUSHO_SESSION_FILE_CORRUPT');
    }
    return parsed as Message[];
  }

  async save(id: string, messages: readonly Message[]): Promise<void> {
    const file = this.fileFor(id);
    await mkdir(this.dir, { recursive: true });
    await writeFileAtomic(file, JSON.stringify(messages, encodeBytes));
    await removeLegacyFile(this.dir, fileNameOf(id), legacyNamesOf(id));
  }

  async delete(id: string): Promise<void> {
    await rm(this.historyFor(id).dir, { recursive: true, force: true });
    await this.deleteTranscript(id);
  }

  async deleteTranscript(id: string): Promise<void> {
    await rm(this.fileFor(id), { force: true });
    await removeLegacyFile(this.dir, fileNameOf(id), legacyNamesOf(id));
  }

  private historyFor(id: string): ReturnType<typeof historyPaths> {
    assertSessionId(id);
    return historyPaths(this.dir, fileNameOf(id));
  }

  private async transcriptTime(id: string): Promise<string | undefined> {
    const found = (await stat(this.fileFor(id)).catch(() => undefined)) ?? (await this.legacyStat(id));
    return found && new Date(found.mtimeMs).toISOString();
  }

  private async legacyStat(id: string): Promise<Stats | undefined> {
    const legacy = await findLegacyFile(this.dir, fileNameOf(id), legacyNamesOf(id));
    return legacy === undefined ? undefined : stat(legacy).catch(() => undefined);
  }

  private async withHistoryLock<T>(id: string, task: (paths: ReturnType<typeof historyPaths>) => Promise<T>): Promise<T> {
    const paths = this.historyFor(id);
    await ensureHistoryDir(paths.dir);
    return withFileLock(paths.lock, () => task(paths), { timeoutMs: LOCK_WAIT_MS, staleMs: this.staleLockMs, busyCode: 'LOUSHO_STORAGE_BUSY' });
  }

  async loadMetadata(id: string): Promise<SessionMetadata | undefined> {
    const paths = this.historyFor(id);
    const stored = await readMetaFile(paths.meta, id);
    if (stored) {
      const { events } = await readEventLog(paths.events, id);
      const last = events.length === 0 ? 0 : events[events.length - 1].sequence;
      return last > stored.lastSequence ? { ...stored, lastSequence: last } : stored;
    }
    const time = await this.transcriptTime(id);
    const { events } = await readEventLog(paths.events, id);
    if (events.length > 0) {
      const last = events[events.length - 1];
      return { ...legacyMetadata(id, events[0].timestamp, last.timestamp), lastSequence: last.sequence, history: time === undefined ? 'complete' : 'partial' };
    }
    return time === undefined ? undefined : legacyMetadata(id, time, time);
  }

  async saveMetadata(id: string, metadata: SessionMetadataInput): Promise<SessionMetadata> {
    return this.withHistoryLock(id, async (paths) => {
      const { events } = await readEventLog(paths.events, id);
      const merged = mergeMetadata(id, await readMetaFile(paths.meta, id), metadata, {
        hasTranscript: (await this.transcriptTime(id)) !== undefined,
        lastSequence: events.length === 0 ? 0 : events[events.length - 1].sequence,
      });
      await writeMetaFile(paths.meta, merged);
      return merged;
    });
  }

  async appendEvents(id: string, events: readonly SessionEventInput[]): Promise<SessionEvent[]> {
    return this.withHistoryLock(id, async (paths) => {
      const log = await readEventLog(paths.events, id);
      const byId = new Map(log.events.map((event) => [event.id, event]));
      const last = log.events.length === 0 ? 0 : log.events[log.events.length - 1].sequence;
      const { results, fresh } = planAppend(id, events, last, (eventId) => byId.get(eventId));
      if (fresh.length === 0) return results;
      const hasTranscript = (await this.transcriptTime(id)) !== undefined;
      let stored = await readMetaFile(paths.meta, id);
      if (!stored) {
        stored = mergeMetadata(id, undefined, {}, { hasTranscript, lastSequence: last });
        await writeMetaFile(paths.meta, stored);
      }
      await appendEventLines(paths.events, log, fresh);
      await writeMetaFile(paths.meta, mergeMetadata(id, stored, {}, { hasTranscript, lastSequence: fresh[fresh.length - 1].sequence }));
      return results;
    });
  }

  async readEvents(id: string, options: SessionReadEventsOptions = {}): Promise<SessionEvent[]> {
    const { events } = await readEventLog(this.historyFor(id).events, id);
    const after = options.afterSequence ?? 0;
    return events.filter((event) => event.sequence > after);
  }

  async list(options: SessionListOptions = {}): Promise<SessionListPage> {
    const stored = await listMetaFiles(this.dir);
    const current = await Promise.all(stored.map((metadata) => this.loadMetadata(metadata.id).catch(() => undefined)));
    return pageOf(current.filter((metadata): metadata is SessionMetadata => metadata !== undefined), options);
  }

  /**
   * Compare-and-swap under a lock file (`<id>.json.lock`, created with `O_EXCL`), so writers in other processes
   * wait for each other. A lock older than `staleLockMs` (its writer crashed) is taken over by one writer only
   * (see `withFileLock`).
   */
  async saveIf(id: string, expectedRevision: string, messages: readonly Message[]): Promise<boolean> {
    const lock = `${this.fileFor(id)}.lock`;
    await mkdir(this.dir, { recursive: true });
    return withFileLock(
      lock,
      async () => {
        if (transcriptRevision(await this.load(id)) !== expectedRevision) return false;
        await this.save(id, messages);
        return true;
      },
      { timeoutMs: LOCK_WAIT_MS, staleMs: this.staleLockMs, busyCode: 'LOUSHO_STORAGE_BUSY' }
    );
  }
}
