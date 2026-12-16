/**
 * `acpSubagent()`: an external agent that speaks the Agent Client Protocol (Claude Code, Codex, Gemini CLI, another
 * `lousho acp`) as a sub-agent behind the `task` tool. Built on `AcpClient` and `defineRemoteSubagent()`.
 */
import { isAbsolute } from 'node:path';
import { AcpClient, type AcpAgentDefinition, type AcpClientOptions, type AcpRemoteSession } from '../acp/client/AcpClient';
import { AcpClientError } from '../acp/client/errors';
import type { AcpClientEvent } from '../acp/client/events';
import type { AcpPermissionApprover } from '../acp/client/permission';
import type { PlanEntry, StopReason, ToolCallStatus, ToolKind } from '../acp/client/protocol';
import { SDKError } from '../execution/errors';
import { newId } from '../utils/id';
import { defineRemoteSubagent } from './remoteAgent';
import type { RemoteRunOptions, RemoteSubagent } from './types';

/** Options of {@link acpSubagent}. */
export interface AcpSubagentOptions {
  /** How to start the external agent: spawned once, on the first task, and shared by every task. */
  agent: AcpAgentDefinition;
  /** What the agent is for, shown to the lead model. */
  description: string;
  /** Name used in results and errors; defaults to the key in `subagents`. */
  name?: string;
  /** Absolute working directory every task's ACP session opens in. */
  cwd: string;
  /** Decides the agent's permission requests; without one every request is rejected. */
  approver?: AcpPermissionApprover;
  /** Other `AcpClient.start()` options. */
  client?: Omit<AcpClientOptions, 'approver'>;
  /** Most characters of the agent's answer returned to the lead; longer answers keep their end. Default 8,000. */
  maxSummaryChars?: number;
}

/** One tool call the external agent reported during a task. */
export interface AcpSubagentToolCall {
  /** The agent's id for the tool call. */
  id: string;
  /** The agent's short label for the call, when it gave one. */
  title?: string;
  /** What kind of work the call does (read, edit, execute, ...), when reported. */
  kind?: ToolKind | null;
  /** The call's last reported status. */
  status?: ToolCallStatus | null;
}

/** What one task on an external ACP agent came to. */
export interface AcpSubagentResult {
  /** The lead's task id, when it gave one. */
  taskId?: string;
  /** The agent definition's id. */
  agentId: string;
  /** The lead's session id for the task: the same id continues the same agent session. */
  sessionId: string;
  /** The agent's own session id. */
  remoteSessionId: string;
  /**
   * `completed` for `end_turn`, `partial` when the agent ran out of tokens or turns, `blocked` for a refusal and
   * `cancelled` when the agent ended the turn as cancelled. A task that failed throws instead of returning.
   */
  status: 'completed' | 'partial' | 'blocked' | 'cancelled';
  /** The agent's ACP stop reason. */
  stopReason: StopReason;
  /** The agent's answer of this turn, cut to `maxSummaryChars`. */
  summary: string;
  /** Whether `summary` was cut. */
  truncated: boolean;
  /** Whether the task continued an agent session it had already opened (false on a fresh one). */
  continued: boolean;
  /** The tool calls the agent reported, last state of each (at most 100). */
  toolCalls: AcpSubagentToolCall[];
  /**
   * Paths of the edit, delete and move tool calls the agent reported. A claim by the agent, not a measured change:
   * check the workspace itself before relying on it.
   */
  claimedFiles: string[];
  /** The agent's last plan in this turn, when it sent one. */
  plan?: PlanEntry[];
}

/** An external ACP agent as a sub-agent; `runTask()` gives the structured result, `run()` the lead's text. */
export interface AcpSubagent extends RemoteSubagent {
  /** Runs one task, like `run()`, and resolves with its structured result. */
  runTask(prompt: string, options?: RemoteRunOptions): Promise<AcpSubagentResult>;
  /** Closes every agent session and stops the agent process. Later tasks start it again. */
  close(): Promise<void>;
}

const STATUS: Record<StopReason, AcpSubagentResult['status']> = {
  end_turn: 'completed',
  max_tokens: 'partial',
  max_turn_requests: 'partial',
  refusal: 'blocked',
  cancelled: 'cancelled',
};
const CHANGING_KINDS: ReadonlySet<string> = new Set(['edit', 'delete', 'move']);
const MAX_TOOL_CALLS = 100;
const MAX_CLAIMED_FILES = 50;

/** What one turn's events add up to. */
class TurnRecord {
  private readonly text: string[] = [];
  private readonly calls = new Map<string, AcpSubagentToolCall>();
  private readonly files = new Set<string>();
  plan?: PlanEntry[];

  add(event: AcpClientEvent): void {
    if (event.type === 'message' && event.role === 'agent' && event.content.type === 'text') this.text.push(event.content.text);
    else if (event.type === 'plan') this.plan = event.entries;
    else if (event.type === 'tool_call' || event.type === 'tool_call_update') {
      const { toolCallId, title, kind, status, locations } = event.toolCall;
      const known = this.calls.get(toolCallId);
      if (!known && this.calls.size >= MAX_TOOL_CALLS) return;
      const call = { ...known, id: toolCallId, ...(title != null && { title }), ...(kind != null && { kind }), ...(status != null && { status }) };
      this.calls.set(toolCallId, call);
      if (call.kind && CHANGING_KINDS.has(call.kind)) {
        for (const { path } of locations ?? []) if (this.files.size < MAX_CLAIMED_FILES) this.files.add(path);
      }
    }
  }

  answer(max: number): { summary: string; truncated: boolean } {
    const full = this.text.join('');
    if (full.length <= max) return { summary: full, truncated: false };
    return { summary: `[Earlier output was cut.]\n${full.slice(full.length - max)}`, truncated: true };
  }

  toolCalls(): AcpSubagentToolCall[] {
    return [...this.calls.values()];
  }

  claimedFiles(): string[] {
    return [...this.files];
  }
}

/** The lead's text for a task result: the answer, then a footer that states the outcome. */
function resultText(name: string, result: AcpSubagentResult): string {
  const files = result.claimedFiles.length > 0 ? `, files it reports changing: ${result.claimedFiles.join(', ')}` : '';
  const footer = `[ACP sub-agent '${name}': session '${result.sessionId}', status '${result.status}', stop reason '${result.stopReason}', ` +
    `${result.toolCalls.length} tool call${result.toolCalls.length === 1 ? '' : 's'}${files}${result.taskId ? `, taskId '${result.taskId}'` : ''}]`;
  return result.summary ? `${result.summary}\n\n${footer}` : footer;
}

function failed(label: string, error: unknown): SDKError {
  const reason = error instanceof AcpClientError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
  return new SDKError(`${label} failed: ${reason}`, 'LOUSHO_REMOTE_REQUEST_FAILED');
}

/**
 * Uses an external ACP agent as a sub-agent: put it in `createAgent({ subagents })` next to local ones. The agent
 * process starts on the first task and is shared by every task until `close()`. Each task opens an ACP session in
 * `cwd`; a `task` call that resumes a task continues the same session while the process lives. The lead's abort
 * signal cancels the turn. The agent's permission requests go to `approver` (rejected without one); they do not
 * pause the lead. The agent runs under its own permissions, so a lead with `deny` or `ask` rules cannot delegate to it.
 *
 * @example
 * ```ts
 * const coder = acpSubagent({
 *   description: 'Edits code with an external coding agent',
 *   agent: { id: 'coder', command: 'my-acp-agent', args: [], startupTimeoutMs: 30_000, requestTimeoutMs: 30_000, shutdownTimeoutMs: 5_000 },
 *   cwd: process.cwd(),
 * });
 * const lead = createAgent({ provider, subagents: { coder } });
 * // ... later
 * await coder.close();
 * ```
 */
export function acpSubagent(options: AcpSubagentOptions): AcpSubagent {
  if (typeof options.cwd !== 'string' || !isAbsolute(options.cwd)) {
    throw new SDKError("acpSubagent: 'cwd' must be an absolute directory, e.g. acpSubagent({ cwd: process.cwd(), ... }).", 'LOUSHO_CONFIG_INVALID');
  }
  const maxSummaryChars = options.maxSummaryChars ?? 8_000;
  let starting: Promise<AcpClient> | undefined;
  /** Agent sessions by the lead's session id, for the client that opened them. */
  let sessions = new Map<string, AcpRemoteSession>();

  const restart = (): Promise<AcpClient> => {
    // A client that exited took its sessions with it: their ids mean nothing to a new process.
    sessions = new Map();
    const attempt = AcpClient.start(options.agent, { ...options.client, ...(options.approver && { approver: options.approver }) });
    starting = attempt;
    attempt.catch(() => {
      if (starting === attempt) starting = undefined;
    });
    return attempt;
  };
  const client = async (): Promise<AcpClient> => {
    const pending = starting;
    if (pending) {
      const current = await pending.catch(() => undefined);
      if (current?.state === 'ready') return current;
      // Another task already started a new one while this one waited.
      if (starting !== pending) return client();
    }
    return restart();
  };

  const runTask = async (prompt: string, run: RemoteRunOptions = {}): Promise<AcpSubagentResult> => {
    const { name = options.name ?? options.agent.id, signal, sessionId = newId('task'), taskId } = run;
    const label = `ACP sub-agent '${name}' (session '${sessionId}')`;
    if (run.decision) {
      throw new SDKError(`${label} never pauses the lead for approval, so there is no approval to decide.`, 'LOUSHO_CONFIG_INVALID');
    }
    signal?.throwIfAborted();
    let acp: AcpClient;
    try {
      acp = await client();
    } catch (error) {
      throw failed(label, error);
    }
    const known = sessions.get(sessionId);
    let session: AcpRemoteSession;
    try {
      session = known ?? await acp.newSession({ cwd: options.cwd });
    } catch (error) {
      throw failed(label, error);
    }
    sessions.set(sessionId, session);
    const record = new TurnRecord();
    const unsubscribe = acp.subscribe((event) => {
      if (event.sessionId === session.id) record.add(event);
    });
    try {
      const { stopReason } = await session.prompt(prompt, { ...(signal && { signal }) });
      signal?.throwIfAborted();
      const { summary, truncated } = record.answer(maxSummaryChars);
      return {
        ...(taskId !== undefined && { taskId }),
        agentId: acp.agentId,
        sessionId,
        remoteSessionId: session.remoteSessionId,
        status: STATUS[stopReason],
        stopReason,
        summary,
        truncated,
        continued: known !== undefined,
        toolCalls: record.toolCalls(),
        claimedFiles: record.claimedFiles(),
        ...(record.plan && { plan: record.plan }),
      };
    } catch (error) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : error;
      throw failed(label, error);
    } finally {
      unsubscribe();
    }
  };

  const subagent: AcpSubagent = {
    name: options.name,
    description: options.description,
    runTask,
    async run(prompt, run = {}) {
      const result = await runTask(prompt, run);
      return resultText(run.name ?? options.name ?? options.agent.id, result);
    },
    async close() {
      const current = starting;
      starting = undefined;
      const open = [...sessions.values()];
      sessions = new Map();
      const acp = await current?.catch(() => undefined);
      if (!acp) return;
      await Promise.allSettled(open.map((session) => session.close()));
      await acp.close();
    },
  };
  return defineRemoteSubagent(subagent);
}
