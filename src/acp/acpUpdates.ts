import type { PlanEntry, PlanEntryStatus, SessionUpdate, StopReason, ToolCallContent, ToolCallStatus, ToolKind } from '@agentclientprotocol/sdk';
import type { AgentEvent, AgentEventOf, AgentEventType } from '../execution/agentEvents';

export const STOP_REASONS: ReadonlyMap<string, StopReason> = new Map<string, StopReason>([
  ['max-steps', 'max_turn_requests'],
  ['budget-exceeded', 'max_tokens'],
  ['length', 'max_tokens'],
  ['guardrail', 'refusal'],
  ['content_filter', 'refusal'],
  ['aborted', 'cancelled'],
]);

const TOOL_KINDS: ReadonlyMap<string, ToolKind> = new Map<string, ToolKind>([
  ['read_file', 'read'],
  ['edit_file', 'edit'],
  ['propose_edit', 'edit'],
  ['apply_edit', 'edit'],
  ['shell', 'execute'],
  ['exec', 'execute'],
  ['web_fetch', 'fetch'],
]);

const PLAN_STATUSES: ReadonlySet<string> = new Set<PlanEntryStatus>(['pending', 'in_progress', 'completed']);

export const toolKind = (toolName: string): ToolKind => TOOL_KINDS.get(toolName) ?? 'other';
export const textContent = (value: string) => ({ type: 'text' as const, text: value });
export const toolOutput = (value: string): ToolCallContent[] => [{ type: 'content', content: textContent(value) }];
const show = (value: unknown) => (typeof value === 'string' ? value : (JSON.stringify(value) ?? 'null'));

export interface UpdateContext {
  contextWindow?: number;
}

type Updates = { [K in AgentEventType]?: (event: AgentEventOf<K>, context: UpdateContext) => SessionUpdate | undefined };

const UPDATES: Updates = {
  'text.delta': (e) => (e.text ? { sessionUpdate: 'agent_message_chunk', content: textContent(e.text) } : undefined),
  'reasoning.delta': (e) => (e.text ? { sessionUpdate: 'agent_thought_chunk', content: textContent(e.text) } : undefined),
  'tool.start': (e) => ({ sessionUpdate: 'tool_call', toolCallId: e.toolCallId, title: e.toolName, kind: toolKind(e.toolName), status: 'in_progress', rawInput: e.args }),
  'tool.resume': (e) => ({ sessionUpdate: 'tool_call_update', toolCallId: e.toolCallId, status: 'in_progress' }),
  'tool.done': (e) => ({ sessionUpdate: 'tool_call_update', toolCallId: e.toolCallId, status: 'completed', content: toolOutput(show(e.result)), rawOutput: e.result }),
  'tool.error': (e) => ({ sessionUpdate: 'tool_call_update', toolCallId: e.toolCallId, status: 'failed', content: toolOutput(e.error.message), rawOutput: { error: e.error.message } }),
  'todo.updated': (e) => ({
    sessionUpdate: 'plan',
    entries: e.todos.map((todo): PlanEntry => ({
      content: todo.content,
      status: PLAN_STATUSES.has(todo.status) ? todo.status : 'pending',
      priority: 'medium',
    })),
  }),
  'step.done': (e, context) => {
    const { usage } = e;
    if (!usage || usage.estimated || !context.contextWindow || !Number.isSafeInteger(usage.totalTokens) || usage.totalTokens <= 0) return undefined;
    return { sessionUpdate: 'usage_update', used: usage.totalTokens, size: context.contextWindow };
  },
};

export function sessionUpdateOf(event: AgentEvent, context: UpdateContext): SessionUpdate | undefined {
  if (event.subagent) return undefined;
  if (event.type === 'compaction.start' && event.contextWindow > 0) context.contextWindow = event.contextWindow;
  return (UPDATES[event.type] as ((e: AgentEvent, c: UpdateContext) => SessionUpdate | undefined) | undefined)?.(event, context);
}

const TERMINAL: ReadonlySet<ToolCallStatus> = new Set<ToolCallStatus>(['completed', 'failed']);

export class ToolCallLifecycle {
  private readonly statuses = new Map<string, ToolCallStatus | undefined>();

  admit(update: SessionUpdate): boolean {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return true;
    const prior = this.statuses.get(update.toolCallId);
    if (prior && TERMINAL.has(prior)) return false;
    if (prior === 'in_progress' && update.status === 'pending') return false;
    this.statuses.set(update.toolCallId, update.status ?? prior);
    return true;
  }

  unfinished(): string[] {
    return [...this.statuses].filter(([, status]) => !status || !TERMINAL.has(status)).map(([id]) => id);
  }

  clear(): void {
    this.statuses.clear();
  }
}
