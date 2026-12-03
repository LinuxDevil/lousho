import type { ContentPart, Message } from '../providers/llm';
import { textOf } from '../providers/content';
import type { AgentEvent, AgentEventError } from '../execution/agentEvents';
import { SDKError } from '../execution/errors';
import { scrubSecrets } from '../execution/scrubSecrets';
import type { SessionStore } from './sessionStore';

/** Version of the stored session metadata and event envelope. */
export const SESSION_HISTORY_SCHEMA_VERSION = 1 as const;

/** Which part of the system recorded a session event. */
export type SessionEventSource = 'native' | 'acp' | 'mcp' | 'verification' | 'orchestrator';

/** A user prompt as recorded in session history. */
export interface SessionUserMessage {
  /** Discriminant. */
  type: 'user.message';
  /** The prompt text or parts. */
  content: string | ContentPart[];
}

/** What a session event carries: an agent stream event or a user prompt. */
export type SessionEventPayload = AgentEvent | SessionUserMessage;

/** An event to append to a session's history. */
export interface SessionEventInput {
  /** Idempotency key: appending an id the session already has is a no-op. */
  id: string;
  /** The recorded event. */
  event: SessionEventPayload;
  /** The turn the event belongs to. */
  turnId?: string;
  /** Default `'native'`. */
  source?: SessionEventSource;
  /** ISO-8601 time; default the event's own `timestamp` or now. */
  timestamp?: string;
}

/** A stored session event: the payload in its durable envelope. */
export interface SessionEvent {
  /** The idempotency key it was appended with. */
  id: string;
  /** The session it belongs to. */
  sessionId: string;
  /** 1 for the first event of the session, then +1 per event. */
  sequence: number;
  /** The turn it belongs to. */
  turnId?: string;
  /** Who recorded it. */
  source: SessionEventSource;
  /** Always {@link SESSION_HISTORY_SCHEMA_VERSION}. */
  schemaVersion: number;
  /** ISO-8601 time. */
  timestamp: string;
  /** The recorded payload, with secrets scrubbed. */
  event: SessionEventPayload;
}

/** Whether a session is open for turns. */
export type SessionStatus = 'active' | 'closed';

/** How much user-facing history a session has: all of it, none (a legacy transcript) or only what came after an upgrade. */
export type SessionHistoryCoverage = 'complete' | 'none' | 'partial';

/** The agent definition a session runs. */
export interface SessionAgentRef {
  /** Agent name. */
  name: string;
  /** Agent version. */
  version?: string;
}

/** The metadata fields a caller sets; credentials and environment values have no place here. */
export interface SessionMetadataInput {
  /** The session it was forked from. */
  parentId?: string;
  /** Who owns it; the first write that sets it binds an unowned session, and it never changes after. */
  owner?: string;
  /** The agent definition that runs it. */
  agent?: SessionAgentRef;
  /** Working directory. */
  cwd?: string;
  /** Workspace id. */
  workspace?: string;
  /** Model id. */
  model?: string;
  /** Session mode id. */
  mode?: string;
  /** Reference to the policy version in force. */
  policyVersion?: string;
  /** Display title. */
  title?: string;
  /** Default `'active'`. */
  status?: SessionStatus;
}

/** The stored metadata record of a session. */
export interface SessionMetadata extends SessionMetadataInput {
  /** The session id. */
  id: string;
  /** Always {@link SESSION_HISTORY_SCHEMA_VERSION}. */
  schemaVersion: number;
  /** ISO-8601 time of the first write. */
  createdAt: string;
  /** ISO-8601 time of the last write. */
  updatedAt: string;
  /** Whether the session is open for turns. */
  status: SessionStatus;
  /** Sequence of the last stored event, 0 when none. */
  lastSequence: number;
  /** How much user-facing history is stored. */
  history: SessionHistoryCoverage;
}

/** Options of {@link SessionHistoryStore.readEvents}. */
export interface SessionReadEventsOptions {
  /** Only events with a greater sequence (a replay cursor). */
  afterSequence?: number;
}

/** Options of {@link SessionHistoryStore.list}. */
export interface SessionListOptions {
  /** Only sessions of this owner; without it, only sessions without an owner. */
  owner?: string;
  /** Page size, 1-1000 (default 50). */
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
}

/** One page of {@link SessionHistoryStore.list}, newest first. */
export interface SessionListPage {
  /** The sessions of this page. */
  sessions: SessionMetadata[];
  /** Pass as `cursor` for the next page; absent on the last page. */
  nextCursor?: string;
}

/** A session store that also keeps durable metadata and an append-only, user-facing event history. */
export interface SessionHistoryStore extends SessionStore {
  /** The metadata, a `history: 'none'` record for a legacy transcript, or `undefined` for an unknown session. */
  loadMetadata(id: string): Promise<SessionMetadata | undefined>;
  /** Create or update the metadata; fields left out keep their value. */
  saveMetadata(id: string, metadata: SessionMetadataInput): Promise<SessionMetadata>;
  /** Append events in order; an id already stored resolves to the stored event. */
  appendEvents(id: string, events: readonly SessionEventInput[]): Promise<SessionEvent[]>;
  /** The stored events in sequence order; `[]` for an unknown session. */
  readEvents(id: string, options?: SessionReadEventsOptions): Promise<SessionEvent[]>;
  /** Sessions of one owner, a page at a time. */
  list(options?: SessionListOptions): Promise<SessionListPage>;
  /** Remove only the transcript, keeping metadata and event history (what `session.clear()` does). */
  deleteTranscript(id: string): Promise<void>;
}

/** Whether `store` keeps durable session metadata and event history. */
export function isSessionHistoryStore(store: SessionStore): store is SessionHistoryStore {
  const candidate = store as Partial<SessionHistoryStore>;
  return (
    typeof candidate.loadMetadata === 'function' &&
    typeof candidate.saveMetadata === 'function' &&
    typeof candidate.appendEvents === 'function' &&
    typeof candidate.readEvents === 'function' &&
    typeof candidate.list === 'function' &&
    typeof candidate.deleteTranscript === 'function'
  );
}

const SOURCES: ReadonlySet<string> = new Set<SessionEventSource>(['native', 'acp', 'mcp', 'verification', 'orchestrator']);
const MAX_EVENT_ID = 256;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 1000;

export function scrubDeep<T>(value: T): T {
  if (typeof value === 'string') return scrubSecrets(value) as T;
  if (Array.isArray(value)) return value.map((item: unknown) => scrubDeep(item)) as T;
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubSecrets(key), scrubDeep(item)])) as T;
}

export function corruptHistory(id: string, what: string, cause?: unknown): SDKError {
  return new SDKError(
    `The ${what} of session '${id}' is corrupt and cannot be read (a write cut short?). Delete the session to start over.`,
    'LOUSHO_SESSION_FILE_CORRUPT',
    cause === undefined ? undefined : { cause }
  );
}

function invalid(message: string): SDKError {
  return new SDKError(message, 'LOUSHO_CONFIG_INVALID');
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? scrubSecrets(value) : undefined;
}

function pickMetadata(input: SessionMetadataInput): SessionMetadataInput {
  const record = input as Record<string, unknown>;
  const picked: SessionMetadataInput = {};
  for (const key of ['parentId', 'owner'] as const) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value === '' || scrubSecrets(value) !== value) {
      throw invalid(`Session metadata ${key} must be a non-empty string that does not look like a secret.`);
    }
    picked[key] = value;
  }
  for (const key of ['cwd', 'workspace', 'model', 'mode', 'policyVersion', 'title'] as const) {
    const value = optionalString(record, key);
    if (value !== undefined) picked[key] = value;
  }
  if (input.agent && typeof input.agent.name === 'string') {
    picked.agent = { name: scrubSecrets(input.agent.name), ...(typeof input.agent.version === 'string' && { version: scrubSecrets(input.agent.version) }) };
  }
  if (input.status === 'active' || input.status === 'closed') picked.status = input.status;
  return picked;
}

export function mergeMetadata(
  id: string,
  existing: SessionMetadata | undefined,
  input: SessionMetadataInput,
  options: { hasTranscript: boolean; lastSequence?: number }
): SessionMetadata {
  const picked = pickMetadata(input);
  if (existing?.owner !== undefined && picked.owner !== undefined && picked.owner !== existing.owner) {
    throw new SDKError(`Session '${id}' belongs to another owner; its owner cannot be changed.`, 'LOUSHO_SESSION_FORBIDDEN');
  }
  const now = new Date().toISOString();
  return {
    ...existing,
    ...picked,
    id,
    schemaVersion: SESSION_HISTORY_SCHEMA_VERSION,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    status: picked.status ?? existing?.status ?? 'active',
    lastSequence: Math.max(existing?.lastSequence ?? 0, options.lastSequence ?? 0),
    history: existing?.history ?? (options.hasTranscript ? 'partial' : 'complete'),
  };
}

export function legacyMetadata(id: string, createdAt: string, updatedAt: string): SessionMetadata {
  return { id, schemaVersion: SESSION_HISTORY_SCHEMA_VERSION, createdAt, updatedAt, status: 'active', lastSequence: 0, history: 'none' };
}

export function parseMetadata(id: string, raw: string, reviver?: (key: string, value: unknown) => unknown): SessionMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, reviver);
  } catch (error) {
    throw corruptHistory(id, 'metadata', error);
  }
  const record = parsed as Partial<SessionMetadata> | null;
  if (!record || typeof record !== 'object' || record.id !== id || typeof record.lastSequence !== 'number' || typeof record.createdAt !== 'string') {
    throw corruptHistory(id, 'metadata');
  }
  return record as SessionMetadata;
}

export function parseEventRecord(raw: string, reviver?: (key: string, value: unknown) => unknown): SessionEvent | undefined {
  try {
    const record = JSON.parse(raw, reviver) as Partial<SessionEvent> | null;
    if (record && typeof record.id === 'string' && typeof record.sequence === 'number' && record.event && typeof record.event === 'object') return record as SessionEvent;
  } catch {
    return undefined;
  }
  return undefined;
}

function checkInput(input: SessionEventInput): void {
  if (typeof input?.id !== 'string' || input.id.length === 0 || input.id.length > MAX_EVENT_ID) {
    throw invalid(`A session event id is a string of 1-${MAX_EVENT_ID} characters, got ${JSON.stringify(input?.id)}.`);
  }
  const event = input.event as { type?: unknown } | undefined;
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') throw invalid(`Session event '${input.id}' has no event with a string type.`);
  if (input.source !== undefined && !SOURCES.has(input.source)) throw invalid(`Session event '${input.id}' has an unknown source ${JSON.stringify(input.source)}.`);
  if (input.turnId !== undefined && typeof input.turnId !== 'string') throw invalid(`Session event '${input.id}' has a turnId that is not a string.`);
}

export function planAppend(
  sessionId: string,
  inputs: readonly SessionEventInput[],
  lastSequence: number,
  stored: (eventId: string) => SessionEvent | undefined
): { results: SessionEvent[]; fresh: SessionEvent[] } {
  inputs.forEach(checkInput);
  const added = new Map<string, SessionEvent>();
  const fresh: SessionEvent[] = [];
  let sequence = lastSequence;
  const results = inputs.map((input) => {
    const known = stored(input.id) ?? added.get(input.id);
    if (known) return known;
    const own = (input.event as { timestamp?: unknown }).timestamp;
    sequence += 1;
    const record: SessionEvent = {
      id: input.id,
      sessionId,
      sequence,
      ...(input.turnId !== undefined && { turnId: input.turnId }),
      source: input.source ?? 'native',
      schemaVersion: SESSION_HISTORY_SCHEMA_VERSION,
      timestamp: input.timestamp ?? (typeof own === 'string' ? own : new Date().toISOString()),
      event: scrubDeep(input.event),
    };
    added.set(input.id, record);
    fresh.push(record);
    return record;
  });
  return { results, fresh };
}

export function resolveListOptions(options: SessionListOptions): { owner?: string; limit: number; after?: { createdAt: string; id: string } } {
  const limit = options.limit ?? DEFAULT_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) throw invalid(`list: limit must be an integer from 1 to ${MAX_PAGE}, got ${limit}.`);
  let after: { createdAt: string; id: string } | undefined;
  if (options.cursor !== undefined) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(atob(options.cursor));
    } catch {
      decoded = undefined;
    }
    if (!Array.isArray(decoded) || typeof decoded[0] !== 'string' || typeof decoded[1] !== 'string') throw invalid('list: cursor is not a cursor this store returned.');
    after = { createdAt: decoded[0], id: decoded[1] };
  }
  return { owner: options.owner, limit, after };
}

export function cursorOf(createdAt: string, id: string): string {
  return btoa(JSON.stringify([createdAt, id]));
}

export function newestFirst(a: SessionMetadata, b: SessionMetadata): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export function pageOf(all: readonly SessionMetadata[], options: SessionListOptions): SessionListPage {
  const { owner, limit, after } = resolveListOptions(options);
  const sorted = all.filter((metadata) => metadata.owner === owner).sort(newestFirst);
  const start = after ? sorted.filter((metadata) => newestFirst(metadata, { ...metadata, ...after }) > 0) : sorted;
  const sessions = start.slice(0, limit);
  return start.length > limit ? { sessions, nextCursor: cursorOf(sessions[sessions.length - 1].createdAt, sessions[sessions.length - 1].id) } : { sessions };
}

/** Fields every {@link SessionReplayItem} has. */
export interface SessionReplayBase {
  /** The id of the event it was read from. */
  eventId: string;
  /** The sequence of that event; 0 for a legacy transcript. */
  sequence: number;
  /** The turn it belongs to. */
  turnId?: string;
}

/** A replayed user prompt. */
export interface SessionReplayUser extends SessionReplayBase {
  /** Discriminant. */
  kind: 'user';
  /** The prompt text or parts. */
  content: string | ContentPart[];
}

/** A replayed final agent message. */
export interface SessionReplayAgent extends SessionReplayBase {
  /** Discriminant. */
  kind: 'agent';
  /** The message text. */
  text: string;
}

/** Replayed reasoning the model surfaced. */
export interface SessionReplayThought extends SessionReplayBase {
  /** Discriminant. */
  kind: 'thought';
  /** The reasoning text. */
  text: string;
}

/** A replayed tool call that finished. */
export interface SessionReplayTool extends SessionReplayBase {
  /** Discriminant. */
  kind: 'tool';
  /** The original tool call id. */
  toolCallId: string;
  /** The tool name. */
  toolName: string;
  /** The arguments it ran with. */
  args: Record<string, unknown>;
  /** Whether it succeeded. */
  status: 'completed' | 'failed';
  /** The result, when it completed. */
  result?: unknown;
  /** The error, when it failed. */
  error?: AgentEventError;
}

/** One item of user-facing session history, in replay order. */
export type SessionReplayItem = SessionReplayUser | SessionReplayAgent | SessionReplayThought | SessionReplayTool;

/** What {@link replaySession} returns. */
export interface SessionReplay {
  /** The session's metadata. */
  metadata: SessionMetadata;
  /** `'none'`: the items are a best-effort reading of a legacy transcript, without tool history. */
  history: SessionHistoryCoverage;
  /** The user-facing history, oldest first. */
  items: SessionReplayItem[];
}

function turnOf(event: SessionEvent): { turnId?: string } {
  return event.turnId === undefined ? {} : { turnId: event.turnId };
}

function eventItems(events: readonly SessionEvent[], afterSequence: number): SessionReplayItem[] {
  const args = new Map<string, Record<string, unknown>>();
  const items: SessionReplayItem[] = [];
  for (const record of events) {
    const event = record.event;
    if ('subagent' in event && event.subagent) continue;
    const head = { eventId: record.id, sequence: record.sequence, ...turnOf(record) };
    switch (event.type) {
      case 'user.message':
        items.push({ kind: 'user', ...head, content: event.content });
        break;
      case 'text.done':
        if (event.text !== '') items.push({ kind: 'agent', ...head, text: event.text });
        break;
      case 'reasoning.done':
        if (event.text !== '') items.push({ kind: 'thought', ...head, text: event.text });
        break;
      case 'tool.start':
      case 'tool.resume':
        args.set(event.toolCallId, event.args);
        break;
      case 'tool.done':
        items.push({ kind: 'tool', ...head, toolCallId: event.toolCallId, toolName: event.toolName, args: args.get(event.toolCallId) ?? {}, status: 'completed', result: event.result });
        break;
      case 'tool.error':
        items.push({ kind: 'tool', ...head, toolCallId: event.toolCallId, toolName: event.toolName, args: args.get(event.toolCallId) ?? {}, status: 'failed', error: event.error });
        break;
      default:
        break;
    }
  }
  return items.filter((item) => item.sequence > afterSequence);
}

function transcriptItems(messages: readonly Message[]): SessionReplayItem[] {
  return messages.flatMap((message, index): SessionReplayItem[] => {
    const head = { eventId: `transcript-${index}`, sequence: 0 };
    if (message.role === 'user') return [{ kind: 'user', ...head, content: message.content }];
    if (message.role !== 'assistant') return [];
    const text = textOf(message.content);
    return text === '' ? [] : [{ kind: 'agent', ...head, text }];
  });
}

/** The user-facing history of a stored session, oldest first, without approvals, permissions, system prompts or unfinished tools. */
export async function replaySession(store: SessionHistoryStore, id: string, options: SessionReadEventsOptions = {}): Promise<SessionReplay | undefined> {
  const metadata = await store.loadMetadata(id);
  if (!metadata) return undefined;
  if (metadata.history === 'none') {
    const transcript = (options.afterSequence ?? 0) > 0 ? [] : ((await store.load(id)) ?? []);
    return { metadata, history: 'none', items: transcriptItems(transcript) };
  }
  return { metadata, history: metadata.history, items: eventItems(await store.readEvents(id), options.afterSequence ?? 0) };
}
