import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { AgentEvent } from '../execution/agentEvents';
import type { ContentPart } from '../providers/llm';
import type { SessionEventInput, SessionHistoryStore, SessionMetadataInput, SessionReplayItem } from '../session/sessionHistory';
import { newId } from '../utils/id';
import { textContent, toolKind, toolOutput } from './acpUpdates';

/** Event types an ACP session keeps in its durable history; token deltas and step bookkeeping are left out. */
const RECORDED: ReadonlySet<AgentEvent['type']> = new Set<AgentEvent['type']>([
  'text.done',
  'reasoning.done',
  'tool.start',
  'tool.resume',
  'tool.done',
  'tool.error',
  'todo.updated',
  'run.done',
]);

const TITLE_LIMIT = 80;

/** The title a session gets from its first prompt: its first non-blank line, cut to {@link TITLE_LIMIT} characters. */
export function titleOf(prompt: string): string | undefined {
  const line = prompt.split('\n').map((part) => part.trim()).find((part) => part !== '');
  if (!line) return undefined;
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT - 1)}…` : line;
}

/**
 * Writes one ACP session's user-facing events to a {@link SessionHistoryStore}, in order and in batches,
 * without holding up the turn. {@link flush} waits for every write and reports the first one that failed.
 */
export class AcpHistory {
  private pending: SessionEventInput[] = [];
  private writing: Promise<void> = Promise.resolve();
  private failure?: unknown;
  private titled: boolean;

  constructor(
    private readonly store: SessionHistoryStore,
    private readonly sessionId: string,
    titled: boolean
  ) {
    this.titled = titled;
  }

  /** Records the prompt that starts or answers a turn, and titles an untitled session after it. */
  user(turnId: string, content: string | ContentPart[]): void {
    if (!this.titled && typeof content === 'string') {
      const title = titleOf(content);
      if (title) {
        this.titled = true;
        this.metadata({ title });
      }
    }
    this.push({ id: newId(), turnId, source: 'acp', event: { type: 'user.message', content } });
  }

  /** Records a relayed event of the turn when it belongs in the history. */
  record(event: AgentEvent, turnId: string): void {
    if (event.subagent || !RECORDED.has(event.type)) return;
    this.push({ id: newId(), turnId, source: 'native', event, timestamp: event.timestamp });
  }

  /** Updates the session's metadata after the events queued before it. */
  metadata(input: SessionMetadataInput): void {
    this.enqueue(() => this.store.saveMetadata(this.sessionId, input));
  }

  /** Waits for every queued write; rejects with the first failure. */
  async flush(): Promise<void> {
    this.drain();
    await this.writing;
    if (this.failure !== undefined) throw this.failure;
  }

  private push(input: SessionEventInput): void {
    this.pending.push(input);
    if (this.pending.length === 1) queueMicrotask(() => this.drain());
  }

  private drain(): void {
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    this.enqueue(() => this.store.appendEvents(this.sessionId, batch));
  }

  private enqueue(write: () => Promise<unknown>): void {
    this.drain();
    this.writing = this.writing.then(async () => {
      if (this.failure !== undefined) return;
      try {
        await write();
      } catch (error) {
        this.failure = error;
      }
    });
  }
}

const show = (value: unknown) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null'));

function textOfContent(content: string | ContentPart[]): string {
  if (typeof content === 'string') return content;
  return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
}

/** The `session/update`s that show one replayed history item, as `session/load` sends them. */
export function replayUpdateOf(item: SessionReplayItem): SessionUpdate | undefined {
  switch (item.kind) {
    case 'user': {
      const text = textOfContent(item.content);
      return text === '' ? undefined : { sessionUpdate: 'user_message_chunk', content: textContent(text) };
    }
    case 'agent':
      return { sessionUpdate: 'agent_message_chunk', content: textContent(item.text) };
    case 'thought':
      return { sessionUpdate: 'agent_thought_chunk', content: textContent(item.text) };
    case 'tool':
      return {
        sessionUpdate: 'tool_call',
        toolCallId: item.toolCallId,
        title: item.toolName,
        kind: toolKind(item.toolName),
        status: item.status,
        rawInput: item.args,
        ...(item.status === 'completed'
          ? { content: toolOutput(show(item.result)), rawOutput: item.result }
          : { content: toolOutput(item.error?.message ?? 'Failed.'), rawOutput: { error: item.error?.message ?? 'Failed.' } }),
      };
  }
}
