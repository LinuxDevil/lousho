import type { SessionNotification } from '@agentclientprotocol/sdk';
import type { ContentBlock, PlanEntry, RequestPermissionOutcome, SessionUpdate, StopReason, ToolCall, ToolCallUpdate } from './protocol';
import { AcpClientError } from './errors';

/** A normalized event from an external ACP agent; `sessionId` is the local id, `remoteSessionId` the agent's. */
export type AcpClientEvent = {
  /** Local session id; undefined for a session this client did not open. */
  sessionId: string | undefined;
  /** The agent's session id. */
  remoteSessionId: string;
} & (
    | {
        /** A message, user or thought chunk. */
        type: 'message';
        /** Who produced the chunk. */
        role: 'agent' | 'user' | 'thought';
        /** Chunk content. */
        content: ContentBlock;
        /** Message id, when the agent sends one. */
        messageId?: string | null;
      }
    | {
        /** A new tool call. */
        type: 'tool_call';
        /** The tool call as reported. */
        toolCall: ToolCall;
      }
    | {
        /** A change to a tool call. */
        type: 'tool_call_update';
        /** The changed fields. */
        toolCall: ToolCallUpdate;
      }
    | {
        /** The agent's current plan. */
        type: 'plan';
        /** Plan entries. */
        entries: PlanEntry[];
      }
    | {
        /** The answer sent to a permission request. */
        type: 'permission';
        /** Tool call the request was for. */
        toolCallId: string;
        /** Outcome sent to the agent. */
        outcome: RequestPermissionOutcome;
      }
    | {
        /** The end of a prompt turn. */
        type: 'stop';
        /** Why the turn ended. */
        stopReason: StopReason;
      }
    | {
        /** Any other `session/update`, passed through. */
        type: 'update';
        /** The raw update. */
        update: SessionUpdate;
      }
  );

/** Options for `AcpClient.events()`. */
export type AcpClientEventsOptions = {
  /** Only events for this local session id. */
  sessionId?: string;
  /** Events buffered before the iterator fails with `event_queue_overflow`. */
  maxQueued?: number;
};

const ROLES = { agent_message_chunk: 'agent', user_message_chunk: 'user', agent_thought_chunk: 'thought' } as const;
const DEFAULT_MAX_QUEUED = 10_000;

export function normalizeUpdate(notification: SessionNotification, sessionId: string | undefined): AcpClientEvent {
  const ids = { sessionId, remoteSessionId: notification.sessionId };
  const update = notification.update;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'user_message_chunk':
    case 'agent_thought_chunk': {
      const event: AcpClientEvent = { type: 'message', role: ROLES[update.sessionUpdate], content: update.content, ...ids };
      return update.messageId === undefined ? event : { ...event, messageId: update.messageId };
    }
    case 'tool_call': {
      const { sessionUpdate: _kind, ...toolCall } = update;
      return { type: 'tool_call', toolCall, ...ids };
    }
    case 'tool_call_update': {
      const { sessionUpdate: _kind, ...toolCall } = update;
      return { type: 'tool_call_update', toolCall, ...ids };
    }
    case 'plan':
      return { type: 'plan', entries: update.entries, ...ids };
    default:
      return { type: 'update', update, ...ids };
  }
}

class EventQueue implements AsyncIterableIterator<AcpClientEvent> {
  private readonly buffer: AcpClientEvent[] = [];
  private waiter: ((result: IteratorResult<AcpClientEvent>) => void) | undefined;
  private failure: AcpClientError | undefined;
  private done = false;

  constructor(
    private readonly options: { sessionId?: string; maxQueued: number },
    private readonly detach: (queue: EventQueue) => void
  ) {}

  push(event: AcpClientEvent): void {
    if (this.done || (this.options.sessionId !== undefined && event.sessionId !== this.options.sessionId)) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve({ done: false, value: event });
      return;
    }
    if (this.buffer.length >= this.options.maxQueued) {
      this.failure = new AcpClientError('event_queue_overflow', `ACP event iterator fell more than ${this.options.maxQueued} events behind.`);
      this.buffer.length = 0;
      this.end();
      return;
    }
    this.buffer.push(event);
  }

  end(): void {
    if (this.done) return;
    this.done = true;
    this.detach(this);
    const resolve = this.waiter;
    this.waiter = undefined;
    resolve?.({ done: true, value: undefined });
  }

  next(): Promise<IteratorResult<AcpClientEvent>> {
    const event = this.buffer.shift();
    if (event) return Promise.resolve({ done: false, value: event });
    if (this.failure) {
      const failure = this.failure;
      this.failure = undefined;
      return Promise.reject(failure);
    }
    if (this.done) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  return(): Promise<IteratorResult<AcpClientEvent>> {
    this.buffer.length = 0;
    this.failure = undefined;
    this.end();
    return Promise.resolve({ done: true, value: undefined });
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<AcpClientEvent> {
    return this;
  }
}

export class EventHub {
  private readonly listeners = new Set<(event: AcpClientEvent) => void>();
  private readonly queues = new Set<EventQueue>();
  private closed = false;

  subscribe(listener: (event: AcpClientEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  iterate(options: AcpClientEventsOptions = {}): AsyncIterableIterator<AcpClientEvent> {
    const queue = new EventQueue(
      { sessionId: options.sessionId, maxQueued: Math.max(1, options.maxQueued ?? DEFAULT_MAX_QUEUED) },
      (done) => this.queues.delete(done)
    );
    if (this.closed) queue.end();
    else this.queues.add(queue);
    return queue;
  }

  emit(event: AcpClientEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        continue;
      }
    }
    for (const queue of [...this.queues]) queue.push(event);
  }

  close(): void {
    this.closed = true;
    for (const queue of [...this.queues]) queue.end();
  }
}
