import type {
  ClientConnection,
  CloseSessionRequest,
  CloseSessionResponse,
  DeleteSessionRequest,
  DeleteSessionResponse,
  InitializeRequest,
  InitializeResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import { randomUUID } from 'node:crypto';
import { VERSION } from '../../version';
import { AcpClientError, type AcpClientErrorCode } from './errors';
import { EventHub, normalizeUpdate, type AcpClientEvent, type AcpClientEventsOptions } from './events';
import type { AgentCapabilities, AuthMethod, ContentBlock, Implementation, McpServer, StopReason } from './protocol';
import { permissionOutcome, uniqueOptionIds, type AcpPermissionApprover, type AcpPermissionDecision } from './permission';
import { secretRedactor, spawnAgent, validateDefinition, type AcpAgentDefinition, type AgentProcess, type ExitStatus } from './supervisor';

export type { AcpAgentDefinition } from './supervisor';

type Sdk = typeof import('@agentclientprotocol/sdk');

let sdkModule: Promise<Sdk> | undefined;
function loadSdk(): Promise<Sdk> {
  sdkModule ??= import('@agentclientprotocol/sdk');
  return sdkModule;
}

/** Host options for `AcpClient.start()`. */
export type AcpClientOptions = {
  /** Decides `session/request_permission`; without one every request is rejected. */
  approver?: AcpPermissionApprover;
  /** Client name and version sent in `initialize`. */
  clientInfo?: Implementation;
  /** Called with each redacted stderr line. */
  onStderr?: (line: string) => void;
  /** Resource bounds. */
  limits?: {
    /** Largest inbound frame in bytes. */
    maxFrameBytes?: number;
    /** Characters of stderr kept. */
    maxStderrChars?: number;
    /** Permission requests waiting on the approver at once. */
    maxPendingPermissions?: number;
  };
};

/** Result of one prompt turn on an external ACP agent. */
export type AcpPromptResult = {
  /** Why the agent ended the turn. */
  stopReason: StopReason;
  /** Local session id. */
  sessionId: string;
  /** The agent's session id. */
  remoteSessionId: string;
};

/** A session on an external ACP agent; `id` is local, `remoteSessionId` is the agent's. */
export type AcpRemoteSession = {
  /** Local session id. */
  readonly id: string;
  /** The agent's session id. */
  readonly remoteSessionId: string;
  /** Runs one turn; aborting `signal` cancels it. */
  prompt(prompt: string | ContentBlock[], options?: { signal?: AbortSignal }): Promise<AcpPromptResult>;
  /** Sends `session/cancel` and cancels pending permission requests. */
  cancel(): Promise<void>;
  /**
   * Ends the session here: cancels its turn, waits for it to end (at most `shutdownTimeoutMs`), and sends
   * `session/close` when the agent advertises it, so the agent frees what the session holds. Repeated calls are no-ops.
   */
  close(): Promise<void>;
};

/** One session an agent lists (`session/list`). */
export type AcpSessionSummary = {
  /** The agent's session id: pass it to `loadSession()`, `resumeSession()` or `deleteSession()`. */
  remoteSessionId: string;
  /** Absolute working directory of the session. */
  cwd: string;
  /** Human-readable title, when the agent has one. */
  title?: string;
  /** ISO 8601 time of its last activity, when the agent reports it. */
  updatedAt?: string;
};

/** One page of `session/list`. */
export type AcpSessionPage = {
  /** The sessions on this page. */
  sessions: AcpSessionSummary[];
  /** Pass as `cursor` for the next page; absent on the last page. */
  nextCursor?: string;
};

type SessionState = {
  id: string;
  remoteId: string;
  turn: Promise<unknown> | undefined;
  cancelled: boolean;
  approvals: Set<AbortController>;
  closed?: Promise<void>;
};

type RequestMap = {
  initialize: [InitializeRequest, InitializeResponse];
  'session/new': [NewSessionRequest, NewSessionResponse];
  'session/load': [LoadSessionRequest, LoadSessionResponse];
  'session/resume': [ResumeSessionRequest, ResumeSessionResponse];
  'session/list': [ListSessionsRequest, ListSessionsResponse];
  'session/close': [CloseSessionRequest, CloseSessionResponse];
  'session/delete': [DeleteSessionRequest, DeleteSessionResponse];
  'session/prompt': [PromptRequest, PromptResponse];
};

const DEFAULTS = { maxFrameBytes: 16 * 1024 * 1024, maxStderrChars: 64 * 1024, maxPendingPermissions: 16 };
const CLOSE_SETTLE_MS = 1_000;
const STOP_REASONS: ReadonlySet<string> = new Set<StopReason>(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);

async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, ms));
  });
  try {
    await Promise.race([work.then(() => undefined, () => undefined), expired]);
  } finally {
    clearTimeout(timer);
  }
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}

/** Client for one external ACP agent process: spawns it, negotiates, runs sessions and supervises its lifetime. */
export class AcpClient {
  private negotiated: InitializeResponse = { protocolVersion: 0 };
  private readonly hub = new EventHub();
  private readonly sessions = new Map<string, SessionState>();
  private readonly byRemote = new Map<string, SessionState>();
  private readonly limits: typeof DEFAULTS;
  private readonly connection: ClientConnection;
  private failure: AcpClientError | undefined;
  private failed!: () => void;
  private readonly failedSignal = new Promise<void>((resolve) => (this.failed = resolve));
  private closing: Promise<void> | undefined;
  private terminated: Promise<void> | undefined;
  private pendingApprovals = 0;
  private readonly redact: (text: string) => string;

  private constructor(
    private readonly definition: AcpAgentDefinition,
    private readonly options: AcpClientOptions,
    private readonly agent: AgentProcess,
    private readonly sdk: Sdk,
    limits: typeof DEFAULTS
  ) {
    this.limits = limits;
    this.redact = secretRedactor(definition.env);
    const app = sdk
      .client({ name: options.clientInfo?.name ?? 'lousho' })
      .onRequest(sdk.methods.client.session.requestPermission, ({ params, signal }) => this.handlePermission(params, signal))
      .onNotification(sdk.methods.client.session.update, ({ params }) => this.handleUpdate(params));
    this.connection = app.connect(sdk.ndJsonStream(agent.output, agent.input, { maxMessageBytes: limits.maxFrameBytes }));
    this.connection.signal.addEventListener('abort', () => void this.onConnectionClosed(this.connection.signal.reason), { once: true });
    void agent.exited.then((status) => this.onExit(status));
  }

  /** Spawns the agent and completes `initialize` within `startupTimeoutMs`. */
  static async start(definition: AcpAgentDefinition, options: AcpClientOptions = {}): Promise<AcpClient> {
    validateDefinition(definition);
    const limits = {
      maxFrameBytes: options.limits?.maxFrameBytes ?? DEFAULTS.maxFrameBytes,
      maxStderrChars: options.limits?.maxStderrChars ?? DEFAULTS.maxStderrChars,
      maxPendingPermissions: options.limits?.maxPendingPermissions ?? DEFAULTS.maxPendingPermissions,
    };
    const sdk = await loadSdk();
    const agent = await spawnAgent(definition, { maxStderrChars: limits.maxStderrChars, onStderr: options.onStderr });
    const client = new AcpClient(definition, options, agent, sdk, limits);
    try {
      await client.initialize();
    } catch (error) {
      client.fail(error instanceof AcpClientError ? error : client.error('protocol_error', String(error), 'initialize'));
      await client.terminate(definition.shutdownTimeoutMs);
      throw error;
    }
    return client;
  }

  /** Agent definition id. */
  get agentId(): string {
    return this.definition.id;
  }

  /** Negotiated ACP protocol version. */
  get protocolVersion(): number {
    return this.negotiated.protocolVersion;
  }

  /** Capabilities the agent advertised in `initialize`. */
  get agentCapabilities(): AgentCapabilities {
    return this.negotiated.agentCapabilities ?? {};
  }

  /** Implementation info the agent sent, if any. */
  get agentInfo(): Implementation | undefined {
    return this.negotiated.agentInfo ?? undefined;
  }

  /** Authentication methods the agent advertised. */
  get authMethods(): AuthMethod[] {
    return this.negotiated.authMethods ?? [];
  }

  /** OS process id of the agent. */
  get pid(): number | undefined {
    return this.agent.pid;
  }

  /** `ready` until the client closes or the agent fails. */
  get state(): 'ready' | 'closing' | 'closed' {
    if (this.failure) return 'closed';
    return this.closing ? 'closing' : 'ready';
  }

  /** Redacted, size-bounded tail of the agent's stderr. */
  stderr(): string {
    return this.agent.stderr.text();
  }

  /** Calls `listener` for every normalized event; returns an unsubscribe function. */
  subscribe(listener: (event: AcpClientEvent) => void): () => void {
    return this.hub.subscribe(listener);
  }

  /** Bounded async iterator of normalized events, optionally for one local session. */
  events(options?: AcpClientEventsOptions): AsyncIterableIterator<AcpClientEvent> {
    return this.hub.iterate(options);
  }

  /** Opens a new session on the agent (`session/new`). */
  async newSession(params: { cwd: string; mcpServers?: McpServer[] }): Promise<AcpRemoteSession> {
    const method = this.sdk.methods.agent.session.new;
    const response = await this.call(method, { cwd: params.cwd, mcpServers: params.mcpServers ?? [] }, this.definition.requestTimeoutMs);
    const remoteId: unknown = (response as Partial<NewSessionResponse> | null)?.sessionId;
    if (typeof remoteId !== 'string' || !remoteId) throw this.error('protocol_error', `ACP agent '${this.agentId}' answered ${method} without a session id.`, method);
    if (this.byRemote.has(remoteId)) throw this.error('protocol_error', `ACP agent '${this.agentId}' answered ${method} with an already open session id.`, method);
    return this.attach(this.register(remoteId));
  }

  /** Loads an existing agent session (`session/load`); only when the agent advertises `loadSession`. Its replayed history arrives as events. */
  loadSession(params: { remoteSessionId: string; cwd: string; mcpServers?: McpServer[] }): Promise<AcpRemoteSession> {
    return this.reopen(this.sdk.methods.agent.session.load, this.agentCapabilities.loadSession === true, params);
  }

  /** Reattaches to an existing agent session without replaying its history (`session/resume`); only when the agent advertises it. */
  resumeSession(params: { remoteSessionId: string; cwd: string; mcpServers?: McpServer[] }): Promise<AcpRemoteSession> {
    return this.reopen(this.sdk.methods.agent.session.resume, this.agentCapabilities.sessionCapabilities?.resume != null, params);
  }

  /** Lists the agent's sessions (`session/list`), one page at a time; only when the agent advertises it. */
  async listSessions(params: { cwd?: string; cursor?: string } = {}): Promise<AcpSessionPage> {
    const method = this.sdk.methods.agent.session.list;
    this.supports(method, this.agentCapabilities.sessionCapabilities?.list != null);
    const response = await this.call(method, { ...(params.cwd !== undefined && { cwd: params.cwd }), ...(params.cursor !== undefined && { cursor: params.cursor }) }, this.definition.requestTimeoutMs);
    const raw: unknown = (response as Partial<ListSessionsResponse> | null)?.sessions;
    if (!Array.isArray(raw)) throw this.error('protocol_error', `ACP agent '${this.agentId}' answered ${method} without a session list.`, method);
    const sessions = raw.flatMap((info: unknown): AcpSessionSummary[] => {
      const { sessionId, cwd, title, updatedAt } = (info ?? {}) as Record<string, unknown>;
      if (typeof sessionId !== 'string' || !sessionId || typeof cwd !== 'string' || !cwd) return [];
      return [{
        remoteSessionId: sessionId,
        cwd,
        ...(typeof title === 'string' && { title: this.redact(title) }),
        ...(typeof updatedAt === 'string' && { updatedAt }),
      }];
    });
    const nextCursor: unknown = (response as Partial<ListSessionsResponse>).nextCursor;
    return { sessions, ...(typeof nextCursor === 'string' && nextCursor !== '' && { nextCursor }) };
  }

  /** Deletes one of the agent's sessions (`session/delete`); only when the agent advertises it and the session is not open here. */
  async deleteSession(remoteSessionId: string): Promise<void> {
    const method = this.sdk.methods.agent.session.delete;
    this.supports(method, this.agentCapabilities.sessionCapabilities?.delete != null);
    if (this.byRemote.has(remoteSessionId)) throw this.error('busy', `ACP session '${remoteSessionId}' is open; close it before deleting it.`, method);
    await this.call(method, { sessionId: remoteSessionId }, this.definition.requestTimeoutMs);
  }

  private supports(method: string, advertised: boolean): void {
    if (this.failure) throw this.failure;
    if (this.closing) throw this.error('closed', `ACP client for '${this.agentId}' is closing.`, method);
    if (!advertised) throw this.error('unsupported', `ACP agent '${this.agentId}' does not advertise ${method}.`, method);
  }

  private async reopen(
    method: 'session/load' | 'session/resume',
    advertised: boolean,
    params: { remoteSessionId: string; cwd: string; mcpServers?: McpServer[] }
  ): Promise<AcpRemoteSession> {
    this.supports(method, advertised);
    if (this.byRemote.has(params.remoteSessionId)) throw this.error('busy', `ACP session '${params.remoteSessionId}' is already open.`, method);
    const state = this.register(params.remoteSessionId);
    try {
      await this.call(method, { sessionId: params.remoteSessionId, cwd: params.cwd, mcpServers: params.mcpServers ?? [] }, this.definition.requestTimeoutMs);
    } catch (error) {
      this.forget(state);
      throw error;
    }
    return this.attach(state);
  }

  private forget(state: SessionState): void {
    if (this.sessions.get(state.id) === state) this.sessions.delete(state.id);
    if (this.byRemote.get(state.remoteId) === state) this.byRemote.delete(state.remoteId);
  }

  private closeSession(state: SessionState): Promise<void> {
    state.closed ??= (async () => {
      const method = this.sdk.methods.agent.session.close;
      const turn = state.turn;
      if (turn) {
        await this.cancelSession(state);
        await within(turn.catch(() => undefined), this.definition.shutdownTimeoutMs);
      }
      try {
        if (!this.failure && !this.closing && this.agentCapabilities.sessionCapabilities?.close != null) {
          await this.call(method, { sessionId: state.remoteId }, this.definition.requestTimeoutMs);
        }
      } finally {
        this.forget(state);
      }
    })();
    return state.closed;
  }

  /** Cancels active turns, waits up to `shutdownTimeoutMs`, then kills the agent's process group; a detached (setsid) grandchild survives. */
  close(): Promise<void> {
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async shutdown(): Promise<void> {
    const deadline = Date.now() + this.definition.shutdownTimeoutMs;
    if (!this.failure) {
      const turns = [...this.sessions.values()].flatMap((state) => (state.turn ? [state] : []));
      await within(Promise.all(turns.map((state) => this.cancelSession(state))), deadline - Date.now());
      await within(Promise.race([Promise.allSettled(turns.map((state) => state.turn)), this.failedSignal]), deadline - Date.now());
    }
    this.fail(this.error('closed', `ACP client for '${this.agentId}' was closed.`));
    await this.terminate(deadline - Date.now());
  }

  private terminate(graceMs: number): Promise<void> {
    this.terminated ??= (async () => {
      this.connection.close(this.failure);
      this.agent.endInput();
      if (!this.agent.exitStatus()) {
        this.agent.kill('SIGTERM');
        await within(this.agent.exited, graceMs);
      }
      this.agent.kill('SIGKILL');
      await within(this.agent.exited, CLOSE_SETTLE_MS);
    })();
    return this.terminated;
  }

  private async initialize(): Promise<void> {
    const { sdk } = this;
    const response = await this.call(
      sdk.methods.agent.initialize,
      {
        protocolVersion: sdk.PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: this.options.clientInfo ?? { name: 'lousho', version: VERSION },
      },
      this.definition.startupTimeoutMs,
      'startup_timeout'
    );
    if (response.protocolVersion !== sdk.PROTOCOL_VERSION) {
      throw this.error(
        'unsupported_protocol',
        `ACP agent '${this.agentId}' answered protocol version ${String(response.protocolVersion)}; this client supports ${sdk.PROTOCOL_VERSION}.`,
        sdk.methods.agent.initialize
      );
    }
    this.negotiated = response;
  }

  private register(remoteId: string): SessionState {
    const state: SessionState = { id: `acp-${this.agentId}-${randomUUID()}`, remoteId, turn: undefined, cancelled: false, approvals: new Set() };
    this.sessions.set(state.id, state);
    this.byRemote.set(remoteId, state);
    return state;
  }

  private attach(state: SessionState): AcpRemoteSession {
    return {
      id: state.id,
      remoteSessionId: state.remoteId,
      prompt: (prompt, options) => this.prompt(state, prompt, options?.signal),
      cancel: () => this.cancelSession(state),
      close: () => this.closeSession(state),
    };
  }

  private async prompt(state: SessionState, prompt: string | ContentBlock[], signal?: AbortSignal): Promise<AcpPromptResult> {
    const method = this.sdk.methods.agent.session.prompt;
    if (this.failure) throw this.failure;
    if (this.closing) throw this.error('closed', `ACP client for '${this.agentId}' is closing.`, method);
    if (state.closed) throw this.error('closed', `ACP session '${state.id}' is closed.`, method);
    if (state.turn) throw this.error('busy', `ACP session '${state.id}' already has a prompt running.`, method);
    const blocks: ContentBlock[] = typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt;
    state.cancelled = false;
    const onAbort = () => void this.cancelSession(state);
    const request = this.call(method, { sessionId: state.remoteId, prompt: blocks }, undefined).then((response) => this.stopReason(response, method));
    state.turn = request;
    void request.then(
      (stopReason) => this.endTurn(state, request, stopReason),
      () => this.endTurn(state, request)
    );
    if (signal?.aborted) onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const stopReason = await this.turnDeadline(state, request);
      return { stopReason, sessionId: state.id, remoteSessionId: state.remoteId };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  private stopReason(response: PromptResponse | null, method: string): StopReason {
    const stopReason: unknown = response?.stopReason;
    if (typeof stopReason === 'string' && STOP_REASONS.has(stopReason)) return stopReason as StopReason;
    throw this.error('protocol_error', `ACP agent '${this.agentId}' answered ${method} without a valid stop reason.`, method);
  }

  private async endTurn(state: SessionState, request: Promise<unknown>, stopReason?: StopReason): Promise<void> {
    if (stopReason) {
      await nextTick();
      this.hub.emit({ type: 'stop', stopReason, sessionId: state.id, remoteSessionId: state.remoteId });
    }
    if (state.turn === request) state.turn = undefined;
  }

  private turnDeadline(state: SessionState, request: Promise<StopReason>): Promise<StopReason> {
    const timeoutMs = this.definition.turnTimeoutMs;
    if (timeoutMs === undefined) return request.then(async (stopReason) => (await nextTick(), stopReason));
    const method = this.sdk.methods.agent.session.prompt;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        void this.cancelSession(state);
        reject(this.error('turn_timeout', `ACP agent '${this.agentId}' did not finish ${method} within ${timeoutMs} ms; the turn was cancelled.`, method));
        void this.reapTurn(state, request, method);
      }, timeoutMs);
      request.then(
        async (stopReason) => {
          clearTimeout(timer);
          await nextTick();
          resolve(stopReason);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  private async reapTurn(state: SessionState, request: Promise<unknown>, method: string): Promise<void> {
    const graceMs = this.definition.shutdownTimeoutMs;
    let settled = false;
    await within(request.finally(() => (settled = true)), graceMs);
    if (settled || state.turn !== request || this.failure || this.closing) return;
    this.fail(this.error('turn_timeout', `ACP agent '${this.agentId}' did not end a timed-out turn within ${graceMs} ms of session/cancel and was stopped.`, method, { stderr: this.stderr() }));
    await this.terminate(0);
  }

  private async cancelSession(state: SessionState): Promise<void> {
    state.cancelled = true;
    for (const controller of state.approvals) controller.abort();
    if (this.failure) return;
    await this.connection.agent.notify(this.sdk.methods.agent.session.cancel, { sessionId: state.remoteId }).catch(() => undefined);
  }

  private call<Method extends keyof RequestMap>(
    method: Method,
    params: RequestMap[Method][0],
    timeoutMs: number | undefined,
    timeoutCode: AcpClientErrorCode = 'request_timeout'
  ): Promise<RequestMap[Method][1]> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (settle: () => void) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        settle();
      };
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          finish(() => reject(this.error(timeoutCode, `ACP agent '${this.agentId}' did not answer ${method} within ${timeoutMs} ms.`, method)));
        }, timeoutMs);
      }
      const request = this.connection.agent.request(method as never, params as never) as Promise<RequestMap[Method][1]>;
      request.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => {
          if (error instanceof this.sdk.RequestError) {
            finish(() => reject(this.error('remote_error', `ACP agent '${this.agentId}' failed ${method}: ${this.redact(error.message)}`, method, { rpcCode: error.code })));
            return;
          }
          void this.settledFailure(error, method).then((failure) => finish(() => reject(failure)));
        }
      );
    });
  }

  private async settledFailure(error: unknown, method: string): Promise<AcpClientError> {
    await within(this.failedSignal, this.definition.shutdownTimeoutMs);
    if (this.failure) return this.withMethod(this.failure, method);
    return this.error('protocol_error', `ACP agent '${this.agentId}' connection failed during ${method}: ${error instanceof Error ? error.message : String(error)}`, method, { cause: error });
  }

  private withMethod(failure: AcpClientError, method: string): AcpClientError {
    if (failure.method === method || failure.code === 'closed') return failure;
    return new AcpClientError(failure.code, failure.message.replace(/\.$/, ` before answering ${method}.`), {
      agentId: failure.agentId,
      method,
      exitCode: failure.exitCode,
      signal: failure.signal,
      stderr: failure.stderr,
      cause: failure,
    });
  }

  private async handlePermission(params: RequestPermissionRequest, requestSignal: AbortSignal): Promise<RequestPermissionResponse> {
    const state = this.byRemote.get(params.sessionId);
    if (!state) throw this.sdk.RequestError.sessionNotFound(params.sessionId);
    if (!state.turn || state.cancelled || this.failure || this.closing || !uniqueOptionIds(params.options)) return this.answer(state, params, { outcome: 'cancelled' });
    if (this.pendingApprovals >= this.limits.maxPendingPermissions) {
      throw this.sdk.RequestError.internalError(undefined, `More than ${this.limits.maxPendingPermissions} permission requests are pending.`);
    }
    const controller = new AbortController();
    const onRequestAbort = () => controller.abort();
    requestSignal.addEventListener('abort', onRequestAbort, { once: true });
    state.approvals.add(controller);
    this.pendingApprovals += 1;
    let decision: AcpPermissionDecision | undefined;
    try {
      const approver = this.options.approver;
      if (approver) {
        const request = { agentId: this.agentId, sessionId: state.id, remoteSessionId: state.remoteId, toolCall: params.toolCall, options: params.options };
        decision = await Promise.race([Promise.resolve().then(() => approver(request, controller.signal)), aborted(controller.signal).then(() => undefined)]);
      }
    } catch {
      decision = undefined;
    } finally {
      requestSignal.removeEventListener('abort', onRequestAbort);
      state.approvals.delete(controller);
      this.pendingApprovals -= 1;
    }
    return this.answer(state, params, controller.signal.aborted || state.cancelled ? { outcome: 'cancelled' } : decision);
  }

  private answer(state: SessionState, params: RequestPermissionRequest, decision: AcpPermissionDecision | undefined): RequestPermissionResponse {
    const outcome = permissionOutcome(params.options, decision);
    this.hub.emit({ type: 'permission', toolCallId: params.toolCall.toolCallId, outcome, sessionId: state.id, remoteSessionId: state.remoteId });
    return { outcome };
  }

  private handleUpdate(params: SessionNotification): void {
    this.hub.emit(normalizeUpdate(params, this.byRemote.get(params.sessionId)?.id));
  }

  private async onConnectionClosed(reason: unknown): Promise<void> {
    if (this.failure) return;
    if (reason instanceof this.sdk.MessageTooLargeError) {
      this.fail(this.error('frame_too_large', `ACP agent '${this.agentId}' sent a frame larger than ${reason.maxMessageBytes} bytes.`));
      await this.terminate(this.definition.shutdownTimeoutMs);
      return;
    }
    await within(this.agent.exited, CLOSE_SETTLE_MS);
    if (this.failure) return;
    const detail = reason instanceof Error ? reason.message : String(reason);
    this.fail(this.error('protocol_error', `ACP connection to '${this.agentId}' closed: ${detail}`, undefined, { cause: reason }));
    await this.terminate(this.definition.shutdownTimeoutMs);
  }

  private onExit(status: ExitStatus): void {
    if (this.failure) return;
    const how = status.signal ? `signal ${status.signal}` : `code ${String(status.code)}`;
    this.fail(this.error('process_exited', `ACP agent '${this.agentId}' exited with ${how}.`, undefined, { exitCode: status.code, signal: status.signal, stderr: this.stderr() }));
    void this.terminate(0);
  }

  private fail(error: AcpClientError): void {
    if (this.failure) return;
    this.failure = error;
    this.failed();
    this.hub.close();
  }

  private error(code: AcpClientErrorCode, message: string, method?: string, extra: { rpcCode?: number; cause?: unknown; exitCode?: number | null; signal?: string | null; stderr?: string } = {}): AcpClientError {
    return new AcpClientError(code, message, { agentId: this.agentId, method, ...extra });
  }
}

