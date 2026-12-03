import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { serveAcp } from '../acp/serveAcp';
import { createAgent } from '../createAgent';
import { gitWorkspaceFingerprint } from '../execution/gitWorkspaceFingerprint';
import { workspaceVerificationReadiness } from '../execution/workspaceVerificationReadiness';
import type { WorkspaceVerificationProfile, WorkspaceVerificationReport } from '../execution/verifyWorkspace';
import { createCodingAgentConfig, type CodingAgentOptions } from './codingAgent';

/** One headless coding task with the same approval and verification behavior as ACP. */
export interface RunCodingTaskOptions extends Omit<CodingAgentOptions, 'verificationChecks'> {
  /** Task text supplied by the user. */
  task: string;
  /** Host-approved checks for the workspace. */
  verification?: WorkspaceVerificationProfile;
  /** Cancels the task and outstanding checks. */
  signal?: AbortSignal;
  /** Approves an exact proposed change. Omit to reject all writes. */
  approve?: (proposal: { path: string; before: string; after: string }) => boolean | Promise<boolean>;
}

/** Terminal result of one headless coding task. */
export interface CodingTaskOutcome {
  /** Runtime-generated identity for the task. */
  runId: string;
  /** Independent task status, separate from ACP's prompt stop reason. */
  status: 'verified' | 'unverified' | 'blocked' | 'failed' | 'cancelled' | 'waiting-for-input';
  /** Why the task ended in this state, when available. */
  reason?: string;
  /** The same check evidence emitted over ACP, when verification ran. */
  verification?: WorkspaceVerificationReport;
}

/** Runs a coding task without starting an editor, using the shared ACP run coordinator in process. */
export async function runCodingTask({ root, agent: config, task, verification, signal, approve }: RunCodingTaskOptions): Promise<CodingTaskOutcome> {
  signal?.throwIfAborted();
  const agent = createAgent(createCodingAgentConfig({
    root, agent: config, verificationChecks: verification?.checks.map(({ id }) => id),
  }));
  const input = new PassThrough();
  const lines = createInterface({ input });
  const proposals = new Map<string, { path: string; before: string; after: string }>();
  const proposalCalls = new Set<string>();
  let sessionId: string | undefined;
  let outcome: CodingTaskOutcome | undefined;
  let report: WorkspaceVerificationReport | undefined;
  function send(message: object) {
    if (!input.writableEnded) input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  const cancel = () => {
    if (sessionId) send({ method: 'session/cancel', params: { sessionId } });
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const serving = serveAcp(agent, {
      input: lines,
      verification: verification && {
        cwd: root, profile: verification,
        ensureReady: workspaceVerificationReadiness(root, verification),
        fingerprint: (signal) => gitWorkspaceFingerprint(root, signal),
      },
      write(line) {
        const message = JSON.parse(line);
        if (message.id === 1) {
          sessionId = message.result?.sessionId;
          if (!sessionId || signal?.aborted) return void input.end();
          send({ id: 2, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: task }] } });
        }
        const update = message.params?.update;
        if (update?.sessionUpdate === 'tool_call' && update.title === 'propose_edit') proposalCalls.add(update.toolCallId);
        if (update?.status === 'completed' && proposalCalls.delete(update.toolCallId) && update.rawOutput?.proposalId) {
          proposals.set(update.rawOutput.proposalId, update.rawOutput);
        }
        if (message.method === 'session/request_permission') {
          const call = message.params.toolCall;
          const proposal = call.title === 'apply_edit' ? proposals.get(call.rawInput?.proposalId) : undefined;
          void Promise.resolve().then(async () => proposal && !signal?.aborted && await approve?.(proposal))
            .catch(() => false)
            .then((allow) => send({ id: message.id, result: { outcome: { outcome: 'selected', optionId: allow ? 'allow' : 'reject' } } }));
        }
        if (message.method === '_lousho.com/verification' && message.params.type === 'finished') report = message.params.report;
        if (message.method === '_lousho.com/task_outcome') {
          const { runId, status, reason } = message.params;
          outcome = { runId, status, ...(reason && { reason }), ...(report && { verification: report }) };
        }
        if (message.id === 2) input.end();
      },
    });
    send({ id: 1, method: 'session/new', params: { cwd: resolve(root), mcpServers: [] } });
    await serving;
    if (!outcome) {
      signal?.throwIfAborted();
      throw new Error('The coding task ended without an outcome.');
    }
    return outcome;
  } finally {
    signal?.removeEventListener('abort', cancel);
    lines.close();
    input.end();
    await agent.close();
  }
}
