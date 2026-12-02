# Lousho ACP & Multi-Agent Harness — Master Implementation Plan

**Status:** Proposed engineering specification, revision 2.0  
**Date:** 2026-12-02  
**Scope:** ACP server, ACP client, native agent runtime, external agent delegation, orchestration, security, verification and Agent Window integration.

## 1. Mission and scope

Evolve Lousho into an interoperable agent SDK and a supervisory harness around native and external coding agents. An editor should be able to connect to Lousho via ACP; Lousho should also connect to other ACP agents and coordinate their work. Keep the existing standalone SDK and CLI usable without requiring ACP, a database, or a distributed deployment.

### Existing baseline (reported, not source-audited)

- `src/acp/serveAcp.ts`: `initialize`, `session/new`, `session/prompt`, `session/cancel`, streamed `session/update` messages/thoughts/tool calls, `session/request_permission`, `_lousho.com/*` extensions.
- `src/cli/acp.ts`: `lousho acp`.
- `src/coding/runCodingTask.ts`: in-process consumer.
- `createAgent()`, `SimpleAgent`, `PermissionMode`, `FileSessionStore`, `SqliteStore`, `MemorySessionStore`, `defineRemoteSubagent`, and `RemoteSubagent` are existing integration points as described in the original plan.
- `src/cli/chat.ts` builds agents; `src/execution` contains existing workspace tools.

Before making changes, inspect these components and reuse existing implementations. All proposed signatures and paths below are design targets, not assertions about the current code.

### Goals

1. Conform to all mandatory requirements of a pinned stable ACP v1 schema; implement applicable optional features and publish an explicit capability matrix.
2. Support opt-in unstable v1 capabilities separately; prepare, but do not require, a v2 adapter.
3. Support per-session agent factories and resource isolation while preserving shared-agent compatibility.
4. Provide a production-grade ACP client and structured remote subagents.
5. Unify native and external agent events, session persistence, cancellation and observability.
6. Provide enforceable permissions, execution isolation, scoped MCP connections and credential protection.
7. Add independent verification, workspace integration, task orchestration and an Agent Window-compatible service API.

### Non-goals for initial releases

- Reimplementing Claude Code, Codex, Gemini CLI or their private reasoning loops.
- Guaranteeing that external agents route every action through ACP.
- Implementing ACP v2 before a concrete consumer requires it.
- Mandatory Electron/Code-OSS fork, distributed infrastructure or a full graphical IDE in the SDK.
- Claiming universal sandbox security, perfect prompt-injection resistance or fully automatic correctness.

## 2. Architectural decisions

```mermaid
flowchart TD
    IDE[ACP editor or Agent Window] --> Server[ACP v1 server adapter]
    CLI[CLI and SDK] --> Runtime[Runtime API]
    Server --> Runtime
    V2[Future ACP v2 adapter] -.-> Runtime
    Runtime --> Sessions[Session and turn manager]
    Runtime --> Orchestrator[Task orchestrator]
    Sessions --> Factory[Agent factory]
    Factory --> Native[Native agent harness]
    Factory --> Remote[Remote agent adapter]
    Orchestrator --> Native
    Orchestrator --> Remote
    Remote --> Client[ACP client and process supervisor]
    Client --> External[External ACP agents]
    Native --> Policy[Policy and tool gateway]
    Client --> Policy
    Policy --> Workspace[Workspace and execution providers]
    Policy --> MCP[Session MCP manager]
    External --> Isolation[Restricted execution environment]
    Workspace --> Verify[Independent verification]
    Isolation --> Verify
    Verify --> Integrate[Integration and review]
    Sessions --> Events[Normalized event bus and durable history]
    Native --> Events
    Remote --> Events
    Verify --> Events
    Events --> Server
    Events --> UI[Agent Window projection]
```

**ADR-001:** ACP is an adapter; runtime types and state machines remain protocol-neutral.  
**ADR-002:** Prefer the official `@agentclientprotocol/sdk` and typed method definitions. For new integrations prefer the fluent API if present in the pinned version. Keep the existing transport until parity tests pass; do not rewrite merely for stylistic consistency.  
**ADR-003:** Separate session, turn, task, tool, process and workspace lifecycles.  
**ADR-004:** Shared immutable infrastructure is allowed; authority and mutable session state are isolated.  
**ADR-005:** Fail closed on unsupported permissions and capability-sensitive operations.  
**ADR-006:** An ACP stop reason is not a verified engineering outcome.  
**ADR-007:** Git worktrees isolate checkouts, not process authority. Strong isolation requires a separately enforced execution boundary.  
**ADR-008:** Local-first persistence and execution; distributed workers and remote APIs are optional later adapters.  
**ADR-009:** All automatic recovery and remediation are bounded. Never blindly retry non-idempotent effects.  
**ADR-010:** Preserve public APIs through additive adapters, overloads and explicit deprecation policies.

## 3. Protocol contract and compatibility

Use the exact schema and SDK version selected during Phase 0. The stable SDK entrypoint is `@agentclientprotocol/sdk`; `/unstable` and `/experimental/v2` are distinct feature tracks. An unstable import is not evidence of peer support. Negotiate capabilities per connection and use only supported methods and update variants.

| Area | Candidate coverage | Classification / behavior |
|---|---|---|
| Initialization | `initialize`, implementation info, protocol version, capabilities | Required baseline; negotiate according to pinned spec |
| Authentication | `authenticate`, advertised auth methods | Implement if needed; no fake auth methods |
| Session | `session/new`, `session/prompt`, `session/cancel` | Baseline |
| History | `session/load` | Advertise when supported by retained history, including accurate in-process limits |
| Lifecycle | `session/list`, `session/resume`, `session/close`, `session/delete`, `session/fork` | Implement applicable stable/optional methods; gate unstable ones |
| Configuration | `session/set_config_option`, legacy `session/set_mode`, legacy model selection | Derive exact names and support from pinned schema |
| Agent updates | User/agent messages, surfaced thought chunks, tool calls and updates, plans, config/mode updates | Schema-correct mapping |
| Additional updates | Available commands, usage, session info, compaction, subagent relationships, notices | Advertise/check support where required; no invented wire variants |
| Prompt blocks | Text, resource links, embedded resources, image/audio where supported | Preserve ordering and MIME; advertise only supported media |
| Permission | `session/request_permission` | Both directions; scoped grants, cancellation |
| Filesystem | `fs/read_text_file`, `fs/write_text_file` | Client capabilities; not general filesystem RPC |
| Terminal | create, output, wait_for_exit, kill, release | Client capability; enforce ownership |
| MCP | stdio, HTTP, SSE when supported | Preserve transport kind; advertise only working support |
| Elicitation | Form and URL flows | Use exact pinned schema and negotiated support |
| Extensions | `_lousho.com/*`, `_meta` | Namespaced, documented, versioned, never required for baseline interoperability |

This is an implementation inventory, not a claim that all listed methods are stable in every v1 SDK release. Phase 0 must generate a normative matrix from the pinned schema with direction, request/notification, required/optional/unstable status, capability predicate, handler, test IDs and fallback. Do not declare full coverage if required requirements remain untested. Unknown notifications should not crash the connection; unknown requests get the appropriate protocol error. Never synthesize unsupported standard fields.

### Transport requirements

- NDJSON stdio; stdout exclusively protocol frames, stderr diagnostics with redaction.
- Bidirectional asynchronous dispatch; inbound approvals and tool requests cannot be blocked by an outstanding prompt.
- Enforce frame size, pending request and queue bounds, input validation and backpressure.
- Correlate requests and responses, handle duplicate/stale IDs safely, preserve request error semantics; notifications receive no response.
- On EOF, transport failure or shutdown, settle pending requests, abort owned operations and reclaim resources.
- Use protocol-specific errors from the SDK and spec (e.g., invalid parameters for invalid input); never use `-32602` as a catch-all for unavailable functionality.
- Maintain stable compatibility fixtures and a negotiated capability snapshot for every connection.

## 4. Runtime and session foundation

### 4.1 Factory and backward compatibility

```ts
interface AgentSessionContext {
  sessionId: string;
  parentSessionId?: string;
  ownerId?: string;
  workspace: { cwd: string; allowedRoots: string[]; workspaceId?: string };
  configuration: { mode: string; permissionMode: PermissionMode; model?: string; systemPrompt?: string };
  mcpServers: McpServerSpec[];
  capabilities: NegotiatedCapabilities;
  policy: EffectivePermissionPolicy;
  lifetimeSignal: AbortSignal;
  budget: ExecutionBudget;
}
type AgentFactory = (context: AgentSessionContext) => SimpleAgent | Promise<SimpleAgent>;
// Preserve the existing agent option, add explicit factory or a compatible overload.
```

Compile agent specifications/agent directories once in the CLI. Instantiate a session agent from immutable compiled configuration. Session-local cwd is the coding profile root and verification cwd; never change global `process.cwd()` per session. Only trusted configuration may supply system instructions; ACP user messages and resources are not privileged prompts.

- Dedicated agents own tool registries, mutable configuration, MCP connections and cleanup.
- Shared-agent mode preserves existing `runCodingTask()` behavior; reject incompatible cwd/MCP/model requests if safe isolation cannot be proven.
- Shared infrastructure may include immutable schemas, provider clients, indexing and storage pools; cache keys include tenant/workspace/model scope as applicable.
- Track which resources are owned versus borrowed; close only owned resources.
- Factories may fail halfway through creation: release resources in reverse acquisition order; do not publish a ready session until initialization succeeds.

### 4.2 Runtime API

```ts
interface AgentRuntime {
  createSession(options: CreateSessionOptions): Promise<SessionHandle>;
  restoreSession(options: RestoreSessionOptions): Promise<SessionHandle>;
  startTurn(sessionId: string, input: AgentInput): Promise<TurnHandle>;
  cancelTurn(sessionId: string, turnId: string): Promise<void>;
  configureSession(sessionId: string, patch: SessionConfigPatch): Promise<SessionConfiguration>;
  closeSession(sessionId: string): Promise<void>;
  subscribe(sessionId: string, cursor?: string): AsyncIterable<AgentEvent>;
}
```

Separate session lifetime signal from per-turn signals and child signals. Cancellation must propagate downward without cancelling unrelated siblings. Use one active prompt per session initially; reject or queue explicitly, not interleave transcript mutations. Use exclusive ownership/leases for multi-client attach and mutation. Reconfiguration is atomic at a turn boundary; validate before replacing an agent and preserve history and effective permissions. Do not dispose the previous agent until the replacement succeeds.

```mermaid
stateDiagram-v2
    [*] --> Creating
    Creating --> Ready
    Creating --> Failed
    Ready --> Running
    Running --> WaitingForApproval
    Running --> WaitingForInput
    Running --> WaitingForChildren
    WaitingForApproval --> Running
    WaitingForInput --> Running
    WaitingForChildren --> Running
    Running --> Ready: Turn ended
    Running --> Cancelling
    WaitingForApproval --> Cancelling
    WaitingForInput --> Cancelling
    WaitingForChildren --> Cancelling
    Cancelling --> Ready: Cleanup complete
    Ready --> Closing
    Running --> Closing
    Failed --> Closing
    Closing --> Closed
    Closed --> Creating: Authorized restore
    Closed --> Deleted
```

Task verification is a separate state machine; a session can remain Ready even when a task is blocked or failed.

## 5. Security and authorization

### 5.1 Threat model

Treat model output, repository content, MCP descriptions/results, external agent responses, terminal output, web content and ACP peer input as untrusted. Trust only configured policy, authenticated identity where applicable, explicit user authorization and independently enforced runtime boundaries. Consider malicious repositories, compromised MCP servers, external agents bypassing ACP delegation, path traversal, symlink races, command injection, secret leakage, denial of service and confused-deputy attacks.

```mermaid
flowchart TD
    Call[Proposed action] --> Schema[Validate schema and resolve resource]
    Schema --> Policy[Intersect platform, workspace, parent and session policy]
    Policy --> Decision{Decision}
    Decision -->|Deny| Deny[Return denial]
    Decision -->|Ask| Approval[Scoped user approval]
    Approval --> Recheck[Revalidate resource and policy]
    Decision -->|Allow| Recheck
    Recheck --> Boundary[Enforced execution boundary]
    Boundary --> Result[Bounded result and audit record]
    Deny --> Result
```

### 5.2 Scoped grants

Never implement `allow_always` as a set keyed only by tool name. Use canonical action/resource, session, workspace, agent, identity, policy version, expiry and persistence. `reject_always` is also scoped. Only offer persistent options when a safe resource scope is available. Exact approval semantics should be clear to the user. Revalidate on each execution, including after approval and across restored sessions. Default to session persistence unless a separately authorized durable policy exists. Hard denies cannot be overridden by approval or `bypassPermissions`.

```ts
interface PermissionGrant {
  id: string;
  ownerId?: string;
  sessionId: string;
  agentId?: string;
  workspaceId?: string;
  action: string;
  resource: { kind: 'file' | 'directory' | 'command' | 'network' | 'mcp'; canonicalId: string };
  effect: 'allow' | 'deny';
  persistence: 'once' | 'session' | 'workspace';
  policyVersion: string;
  expiresAt?: number;
}
```

- Child effective authority cannot exceed parent authority; intersect policy constraints and enforce the result on the actual subprocess. Do not forward broad credentials to children by default.
- Approvals bind to immutable request IDs, turn IDs and resource details. Late, duplicate, cancelled or mismatched responses cannot authorize a new operation.
- Approval denial returns a structured failure; the agent may adapt without coercing repeated approval requests.
- Separate agent behavior (`ask`, `plan`, `implement`, `debug`, `review`, `orchestrate`) from permissions (`default`, `plan`, `acceptEdits`, `dontAsk`, `bypassPermissions` legacy compatibility). A mode cannot expand platform authority.
- Never advertise unrestricted bypass as a default choice. Administrative opt-in cannot override the isolation boundary.

### 5.3 Execution security

- Canonicalize paths and enforce permitted roots on actual filesystem operations; reject traversal and escapes through symlinks. Where possible use OS-level boundary enforcement to mitigate check/use races.
- Validate absolute cwd, handle Windows drive/UNC rules and case sensitivity, separate readable and writable roots.
- Prefer direct executable/argument invocation; shell string allowlists alone do not guarantee safety. Treat scripts, dependencies and interpreters as arbitrary code.
- Limit CPU, memory, disk, output, execution time, concurrency and network egress; use process groups/job objects for cleanup where available.
- Separate credentials from logs, transcripts, model context and child environments. Filter environment variables; redact before persistence and streaming, with tests for split-chunk secrets and encoded values where feasible.
- For external agents, enforce filesystem, network, process and credential access in a restricted container/VM/OS sandbox if the agent can act independently. Never advertise a worktree or permission callback as equivalent to such enforcement.
- Do not launch untrusted MCP server commands or unknown ACP binaries without a trust decision. Do not allow repository instructions to change executable allowlists.
- Disable public network exposure by default; a future daemon must authenticate peers, authorize ownership, and protect local endpoints from unauthorized browser access.

## 6. Session-scoped MCP

Move the original Phase 5 into the foundation. Introduce a `SessionMcpManager` with transactional connect, discovery, registration, health, reconnect and disconnect operations.

```mermaid
flowchart TD
    New[New or restored session] --> Validate[Validate transport and trust policy]
    Validate --> Auth{Authorized?}
    Auth -->|No| Reject[Reject or explicit approval]
    Auth -->|Yes| Connect[Connect allowed servers]
    Connect --> Discover[Discover and validate tools]
    Discover --> Namespace[Allocate collision-safe tool IDs]
    Namespace --> Ready[Publish session registry]
    Ready --> Failure{Connection lost?}
    Failure -->|Yes| Recover[Bounded reconnect or unavailable state]
    Recover --> Ready
    Ready --> Close[Close session and release connections]
```

- Map stdio `name`, `command`, `args`, env pairs to the corresponding Lousho spec; preserve stdio/HTTP/SSE transport distinctions and header pairs. Reject invalid or ambiguous duplicates rather than silently overwriting.
- ACP-provided servers belong to that session. Merge with trusted defaults using deterministic conflict rules; explicit same-name replacement requires authorization. Preserve original server identity internally while using provider-compatible tool-name encodings.
- Advertise HTTP/SSE only if the pinned schema and actual client implementation support them. Implement mandatory stdio behavior where required by the selected specification.
- Connect all authorized listed servers as specified; surface failures and document whether a session can proceed in degraded mode. Never silently report tools as available when connection failed.
- Restrict executable origins, endpoints/redirects, network destinations and env/header exposure. Cap connection count, startup time and tool result size. Keep credentials in a secret store or ephemeral references, not transcript metadata.
- Tool discovery changes must update only the owning session; do not mutate a global registry while other sessions are running. Define snapshot versus hot-reload behavior.
- Restore must use current supplied/authorized connection configuration, not expired or revoked credentials.

**Acceptance:** two concurrent sessions with identical MCP tool names but different credentials and roots never see or invoke each other's tools; startup failure leaks no processes; close disconnects owned clients; denied server never starts.

## 7. Internal events, persistence and replay

```ts
interface AgentEvent<T = unknown> {
  id: string;
  sequence: number; // monotonic within session
  type: string;
  sessionId: string;
  turnId?: string;
  taskId?: string;
  agentId: string;
  parentSessionId?: string;
  correlationId?: string;
  timestamp: number;
  source: 'native' | 'acp' | 'mcp' | 'verification' | 'orchestrator';
  schemaVersion: number;
  payload: T;
}
```

Use a discriminated event union in implementation. Event families: session/turn lifecycle, message deltas/finals, tool lifecycle, approval lifecycle, plan/todo, file changes, compaction, child lifecycle, usage, verification, orchestration, transport errors. Do not infer unavailable private reasoning or fabricate thought events. Record only surfaced and permitted content.

```mermaid
flowchart LR
    Native[Native runtime] --> Normalize[Event normalization]
    Remote[External ACP events] --> Normalize
    Verify[Verification and orchestration] --> Normalize
    Normalize --> Log[Durable event history]
    Normalize --> Projection[Session projection]
    Log --> Replay[Replay adapter]
    Projection --> UI[CLI and Agent Window]
    Replay --> ACP[ACP client]
    Context[Separate model context store] --> Restore[Restore reasoning context]
```

- Separate model context (possibly compacted) from user-facing event history, session metadata, artifacts/checkpoints and secrets. Do not delete user-facing history during model compaction.
- Store session ID, parent ID, owner, agent definition/version, cwd, workspace, model, mode, policy reference, schema version, timestamps, title, status and last event sequence. Store remote connection generation and external session mappings where useful; never raw credentials.
- Persist critical events and state transitions atomically where feasible; use idempotent event IDs, crash recovery and explicit migration versions. Bounded queues must not silently drop essential events; coalesce low-priority token deltas or spill to disk.
- `session/load`: restore context and emit schema-appropriate historical user/agent chunks and completed tool history before response, preserving IDs and ordering; do not replay live approval requests, old side effects or secret/system prompts.
- `session/resume`: reattach without replay under v1 semantics if supported; future versions may differ. Reconcile active turn ownership before attach.
- `session/list`: scoped listing, filtering/pagination as specified; no cross-owner metadata disclosure.
- `session/close`: abort owned work, settle pending approvals, release terminals/MCP/agent, drop active registry entry; idempotent under pinned protocol semantics.
- `session/delete`: explicit authorization, no active work, remove retained history according to retention policy; distinguish deletion from close. Implement optional fork only with clear history and authority semantics.
- `MemorySessionStore`: document process-lifetime retention and advertise load only if actual contract is satisfied; preserve current false default if not supported. File/SQLite stores must prove restoration, not merely exist.
- Legacy `Message[]` sessions get best-effort replay; mark missing tool history rather than fabricate it.

## 8. ACP server completion

Refactor `serveAcp()` into a thin adapter over runtime/session services without breaking exported entrypoints.

### Configuration and update mapping

- Return session `configOptions` when supported: behavioral mode, model selector, optional verification mode and constrained permission selector. Return legacy modes when required by compatible clients. Use authoritative config values and exact `config_option_update` / `current_mode_update` variants when permitted by the pinned schema.
- Model switch requires an actual supported model and safe transition path; shared agents that cannot switch reject with a schema-appropriate error. Rebuild/reuse agent only at safe boundary; preserve context and policy.
- Map `todo.updated` to ACP plan with valid statuses/priorities; map internal compaction start/end only into supported compaction fields, not arbitrary names.
- Map tools: `read_file` to read, `edit_file`/`propose_edit`/`apply_edit` to edit, shell/exec to execute, `web_fetch` to fetch; use schema-supported fallback for unknown tools. Maintain stable tool call IDs and correct lifecycle, diff/terminal content only where available.
- Forward supported command, metadata, usage and child-session updates; gate experimental variants. Usage unknown is absent, not zero. Child relationships and IDs must be correctly translated across connections.
- Handle text, resource link and embedded resource blocks. Resolve only authorized resources, preserve MIME and size constraints, do not blindly fetch URLs or turn embedded instructions into system prompts. Advertise image/audio only with actual end-to-end support.
- Ensure valid prompt stop reasons and cancellation response ordering; keep engineering task status separate from ACP stop reason.
- Preserve `_lousho.com/*` extensions with versioned schemas and documented fallback. Do not require extensions from generic clients.

### Elicitation

Read negotiated elicitation capability. Convert `ask_question` pauses to the supported form schema; enum for choices, bounded string for free text. Validate returned data before `approvals.streamAnswer()`. Handle accept, decline, cancellation, timeout and malformed responses. Fallback to existing end-turn-and-answer-next-prompt behavior when unavailable, with explicit pending state. URL mode for sign-in only through the trusted auth flow; do not persist tokens or accept arbitrary callback URLs. Cancel pending elicitation when session/turn closes. Prevent recursive approval/elicitation deadlocks.

## 9. Execution providers and client-delegated tools

Keep the existing local execution layer. Add small adapters, not a wholesale rewrite, then converge on shared abstractions where actual reuse exists.

```ts
interface WorkspaceProvider {
  readText(path: string, range?: { line?: number; limit?: number }): Promise<string>;
  writeText(path: string, content: string, expectedRevision?: string): Promise<void>;
}
interface TerminalProvider {
  create(options: TerminalOptions): Promise<TerminalHandle>;
  output(id: string): Promise<TerminalOutput>;
  waitForExit(id: string): Promise<ExitStatus>;
  kill(id: string): Promise<void>;
  release(id: string): Promise<void>;
}
```

- Local, ACP-backed and sandboxed implementations may expose different optional capabilities. ACP text-file calls do not imply directory listing, binary IO, atomic writes or revision preconditions. Do not promise those unless implemented through a separate negotiated mechanism.
- Export `createAcpFsTools(bridge)` and `createAcpTerminalTools(bridge)` as opt-in adapters. The connection bridge is bound to the owning session and turn; the tool registry is built after negotiation.
- `fs` and `terminal` are client capabilities in ACP v1; server checks them before delegating. A local `clientFs` option controls tool injection, not a fabricated agent capability field.
- Honor unsaved editor buffers when client provides them; define conflict behavior and avoid silently overwriting user edits. If no revision mechanism exists, document limitation and use review/locking where possible.
- Terminal registry binds IDs to session/turn/process owner. Bound output, report truncation, use reliable exit status and timeouts. `release`/`kill` follow protocol semantics; cleanup children and process groups at close.
- On ACP client side, inbound filesystem/terminal requests go through the same policy and workspace providers, not raw unconstrained Node APIs.

## 10. ACP client and process supervision

```mermaid
flowchart TD
    Registry[Trusted agent definition registry] --> Supervisor[ACP process supervisor]
    Supervisor --> Process[External subprocess]
    Process <--> SDK[Official ACP SDK transport]
    SDK --> Router[Inbound request router]
    SDK --> Session[Remote session adapter]
    SDK --> Mapper[Remote event mapper]
    Router --> Policy[Policy and approval broker]
    Router --> FS[Workspace handler]
    Router --> Terminal[Terminal handler]
    Router --> Ask[Elicitation handler]
    Mapper --> Events[Normalized events]
    Session --> Child[Remote subagent adapter]
```

Implement `src/acp/client/` with process supervision, SDK connection, capability negotiation, authentication, session operations, event streaming, inbound request handling and failure translation. Support session new/load/resume/prompt/cancel/configure/close/list as negotiated and applicable. Expose debug CLI `lousho acp-client` optionally, with redacted logs.

```ts
interface AcpAgentDefinition {
  id: string;
  command: string;
  args: string[];
  environmentRef?: string;
  startupTimeoutMs: number;
  requestTimeoutMs: number;
  shutdownTimeoutMs: number;
  maxConcurrentSessions: number;
  isolation: 'local' | 'worktree' | 'container' | 'remote';
  policyId: string;
}
```

- Resolve trusted registry definitions and pinned adapter versions for Claude Code, Codex, Gemini CLI, OpenCode. Verify actual install commands and authentication at integration time; not every distribution exposes ACP natively, and adapters may be necessary.
- Spawn without shell interpolation; filter env; keep stdout protocol-only, stderr diagnostic. Manage process readiness, auth, capability state, timeouts, resource quotas, graceful close and forced termination.
- One process per external task/session initially for simple isolation. Pool only with evidence that session authority, cancellation and process failure domains remain independent.
- Process exit settles pending promises exactly once. Mark interrupted tasks, inspect actual workspace and side effects, then decide whether to resume, retry or require human intervention. Never blindly replay a prompt after an ambiguous write.
- Keep event dispatch live while prompts are outstanding. Do not hold the session mutation lock while waiting for approvals or inbound callbacks.

```mermaid
sequenceDiagram
    participant Parent as Lousho parent
    participant Client as ACP client
    participant Child as External agent
    participant User as Approval broker
    Parent->>Client: Start task
    Client->>Child: initialize and session/new
    Client->>Child: session/prompt
    Child-->>Client: session/update
    Child->>Client: session/request_permission
    Client->>User: Scoped decision
    User-->>Client: Approve or deny
    Client-->>Child: Permission result
    Child-->>Client: Tool and message updates
    Child-->>Client: Prompt response
    Client-->>Parent: Structured result and evidence
```

Cancellation: send negotiated cancellation, wait bounded grace period, cancel owned inbound work, terminate process tree if necessary. Shared processes require special care: killing one may affect other sessions; document and avoid this in initial release.

## 11. Remote subagents and delegation

Extend `defineRemoteSubagent` / `RemoteSubagent` via an additive `acpSubagent()` adapter. Keep text-returning legacy adapters working; normalize richer results internally.

```ts
interface RemoteSubagentResult {
  taskId: string;
  agentId: string;
  sessionId: string;
  status: 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled';
  stopReason?: string;
  summary: string;
  artifacts: { changedFiles: string[]; createdFiles: string[]; deletedFiles: string[]; diffRef?: string };
  verification: VerificationReport;
  usage?: { inputTokens?: number; outputTokens?: number; estimatedCost?: number; durationMs: number };
  errors: AgentError[];
  followupRequired?: boolean;
}
interface RemoteSubagentHandle {
  id: string;
  sessionId: string;
  prompt(task: SubagentTask): Promise<RemoteSubagentResult>;
  cancel(): Promise<void>;
  close(): Promise<void>;
  events(): AsyncIterable<AgentEvent>;
}
```

- Support ephemeral task agents and persistent children for remediation/follow-up. A child task includes objective, explicit acceptance criteria, allowed roots/write scopes, budget, model preference, policy, relevant context references and parent linkage.
- Assign internal child IDs independently of remote IDs; key mappings by connection generation and remote session ID. Never assume global uniqueness of external IDs.
- Forward sanitized child messages, tool events, approvals, plans, errors, usage and changes to the normalized event bus. Emit ACP child-session relationships only if the exact negotiated protocol supports them; fallback to parent tool progress/summary otherwise.
- Parent context receives bounded summaries and artifact references, not every child token. UI can inspect full retained allowed events.
- Enforce max nesting depth, number of children, concurrent workers, aggregate budgets and no delegation cycles. Prevent child escape via MCP or other subprocess paths with actual isolation.
- Parent cancel/close propagates to descendants; child failure is explicit and cannot be mistaken for success. Child authority cannot exceed parent authority.
- Collect diffs and verification independently; distinguish external claims from measured evidence.

## 12. Native agent harness and exposed capabilities

Do not duplicate existing Lousho mechanisms; inventory them and extend gaps. Native model loop must validate every tool request, enforce policy, execute with deadlines, collect bounded structured results, update context and repeat until stop or budget exhaustion.

| Capability | Example tools / behavior | Control |
|---|---|---|
| Discovery | read, grep, glob, list, semantic search | Readable roots and result bounds |
| Code intelligence | symbols, references, diagnostics | Workspace and language support |
| Editing | propose/apply patch, write | Write scopes, conflict checks, review |
| Execution | shell, terminal, test commands | Sandbox, approval, output and deadlines |
| Planning | todo, plan, ask question | Valid transitions, elicitation |
| Delegation | spawn, wait, message, cancel | Child policy and budgets |
| MCP | discovered tools | Trust and per-tool authorization |
| Browser (optional) | navigation, screenshot, interaction | Network and action policy |
| Completion | submit result | Requests verification; never auto-success |

### Context and model controls

- Layer trusted system instructions, project rules, skill metadata, task input, relevant code, tool results and compacted history. Treat retrieved project rules as instructions only within their authorized scope; never as authority to expand permissions.
- Retrieve exact identifiers via grep/glob and optionally semantic retrieval; use bounded, versioned workspace caches. Support skills discovered on demand. Do not load whole repos or full terminal logs into context.
- Track context budget; compact with preserved objective, unresolved tasks, decisions, changed files, test evidence and artifact refs. Preserve original permitted UI history. Keep redaction on all paths.
- Detect malformed tool calls and repeated equivalent actions; use bounded repair, never bypass validation. Model-specific adapters may tune prompts/tool formatting but must share enforcement.
- Enforce model/tool/step/time/delegation budgets and cancellation. Usage may be unknown for external agents; enforce limits that can actually be measured and report estimates explicitly.
- Provide deterministic pre/post execution hooks and stop/verification hooks through trusted configuration. Hooks must be timeout-bounded, permission-aware, auditable and cannot override hard policy. Observational hooks should not mutate runtime decisions.

```mermaid
flowchart TD
    Input[User task] --> Context[Build bounded context]
    Context --> Model[Model adapter]
    Model --> Check{Tool call?}
    Check -->|Yes| Validate[Schema, policy, budget and hook checks]
    Validate --> Execute[Execute authorized tool]
    Execute --> Record[Record bounded result]
    Record --> Context
    Check -->|No| Stop[Turn stop or completion request]
    Stop --> Verify[Task-level verification if configured]
    Verify -->|Remediation permitted| Context
    Verify -->|Done or blocked| Outcome[Report actual outcome]
```

## 13. Workspace management and checkpoints

Allocate workspace handles with explicit read/write roots, base commit, ownership, environment and isolation level. Capture existing dirty changes safely: never reset, stash, overwrite or merge user work without authorization. Git worktrees are useful for parallel changes; containers/VMs enforce stronger boundaries when configured correctly.

```mermaid
flowchart TD
    Base[Authorized base revision] --> A[Task worktree A]
    Base --> B[Task worktree B]
    A --> DA[Patch and artifact A]
    B --> DB[Patch and artifact B]
    DA --> Integration[Integration worktree]
    DB --> Integration
    Integration --> Conflict{Conflicts or scope violations?}
    Conflict -->|Yes| Resolve[Explicit resolution or blocked]
    Resolve --> Integration
    Conflict -->|No| Verify[Integrated verification]
    Verify --> Review[Human review and authorized merge]
```

- Track base revision and all modified/created/deleted files including untracked files; detect external edits. Capture pre/post snapshots without committing automatically to the user's branch. Protect secrets and ignored files in checkpoints.
- Integration applies patches against known bases; reject unintended overlapping writes and surface conflicts. Parallel task write scopes must be disjoint or explicitly coordinated.
- Restore checkpoints only with user-data protection and explicit semantics; does not reverse database/network side effects. Never silently delete dirty worktrees on cleanup.
- Resource ownership includes containers, ports, databases and temporary directories; use isolated test environments, no production credentials by default.
- Enforce quota/retention and provide recovery/export for failed tasks. Artifact paths are authorized, content-addressed where practical and bounded.

## 14. Independent verification and remediation

Verification is an independently supervised task operation, not an ACP prompt result. Capture baseline checks before changes when meaningful; use the same relevant environment and classify pre-existing versus introduced failures.

```ts
interface VerificationProfile {
  name: string;
  checks: Array<{ id: string; command: string; required: boolean; timeoutMs: number }>;
  maxRemediationAttempts: number;
  requireDiffReview: boolean;
  requireAcceptanceCriteria: boolean;
}
type TaskOutcome = 'completed_verified' | 'completed_unverified' | 'partially_completed' | 'blocked' | 'failed' | 'cancelled';
```

Use trusted configuration for verification commands. Repository-controlled scripts are still arbitrary code; run in the appropriate restricted environment. Guard against agents weakening tests, changing verification configuration or hiding failures: compare test/config diffs, require review for modifications, and use external acceptance tests where appropriate.

| Check | Evidence |
|---|---|
| Scope | Actual diff against authorized write roots and requested changes |
| Build/typecheck/lint | Command, environment, exit status, duration and log reference |
| Unit/integration/e2e tests | Test counts, failures, skips and artifacts where available |
| Security | Configured scanner and findings; no universal security guarantee |
| Acceptance | Each criterion linked to test, artifact or explicit human judgment |
| Regression | Baseline versus final result; unexplained failures block strict success |
| Integration | Final combined revision, not only child worktrees |
| Cleanup | Owned temporary resources released or explicitly retained |

```mermaid
flowchart TD
    End[Agent turn ends] --> Collect[Collect actual diff and evidence]
    Collect --> Gates[Run configured independent checks]
    Gates --> Decision{Result}
    Decision -->|All required pass| Verified[Verified completion]
    Decision -->|Failed and retry allowed| Remediate[Assign bounded remediation]
    Remediate --> Collect
    Decision -->|Failed or budget exhausted| Failed[Failed or partial]
    Decision -->|Cannot verify| Blocked[Blocked or explicitly unverified]
```

A required skipped, timed-out or unavailable check is not a pass. Record check status (`passed`, `failed`, `skipped`, `unavailable`, `cancelled`), base/final revision, command exit evidence and limitations. Do not equate a code-review model opinion with a deterministic test. Strict mode must not report verified success without all required evidence. ACP stop reason remains schema-compliant; expose engineering outcome in normal messages or negotiated extensions.

## 15. Multi-agent orchestrator

The orchestrator is optional above the core runtime. Start with explicit user-defined tasks, then add model-assisted planning and dynamic scheduling. A model proposes a graph; deterministic code validates it.

```ts
interface AgentTask {
  id: string;
  objective: string;
  assignedAgent?: string;
  dependencies: string[];
  workspaceId?: string;
  writeScopes: string[];
  acceptanceCriteria: string[];
  budget: ExecutionBudget;
  status: 'pending' | 'ready' | 'running' | 'verifying' | 'completed' | 'blocked' | 'failed' | 'cancelled';
}
```

- Validate unique IDs, acyclic dependencies, scope conflicts, available agents and budgets before scheduling.
- Schedule ready tasks only; concurrency limits per user/agent/workspace and global runtime. Apply fair queueing, bounded retries, cancellation and dependency-failure policy.
- Agent selection uses explicit user preferences, availability, capabilities, costs if known, and permitted tools; no silent provider substitution where data policy or cost changes.
- Support task messages, structured handoffs, artifact references, immutable acceptance criteria with authorized revisions, and persistent child handles.
- Keep scheduler state durable for recovery. Use leases/idempotency keys for distributed execution later; do not promise exactly-once side effects.
- Integrate independent patches in controlled order, run integrated verification and route failures to owners. Require authorization before merging/pushing/deploying.

```mermaid
flowchart TD
    User[Objective] --> Lead[Lead or planner]
    Lead --> Contract[API and acceptance contract]
    Contract --> Backend[Backend agent]
    Contract --> Frontend[Frontend agent]
    Backend --> Integration[Integration workspace]
    Frontend --> Integration
    Integration --> QA[QA agent and independent tests]
    Integration --> Security[Security review]
    QA --> Gate{Required checks pass?}
    Security --> Gate
    Gate -->|No| Repair[Bounded remediation]
    Repair --> Integration
    Gate -->|Yes| Review[Release candidate for review]
```

## 16. Agent Window and developer experience

Expose a protocol-neutral read model plus ACP adapter. A separate UI may be built later without changing runtime behavior. Provide sessions, task tree, parent/child relationships, streamed messages, plans, tools, scoped approval dialogs, elicitation, diffs, terminal references, usage, verification and cancellation. Do not expose secrets or fabricate progress percentages. Show running/waiting/blocked/failed/verified states from actual events.

Support event cursors and reconnect snapshots; replay and live events must have deduplication and an ordered handoff. UI must distinguish proposed edits from applied edits, model completion from verified completion, and actual tool evidence from agent claims. Provide session/workspace ownership, explicit approve/reject, cancel/close, and review controls. Use ACP standard updates where possible; richer Lousho-specific views use a versioned SDK projection or negotiated extension. No UI action should bypass policy.

## 17. Suggested module layout

Keep existing paths as compatibility entrypoints; extract modules incrementally after inspecting actual repository organization.

```text
src/
  acp/
    serveAcp.ts                  # existing public compatibility facade
    server/                     # handlers, capabilities, replay, updates, errors
    client/                     # AcpClient, process manager, remote session, inbound handlers
    shared/                     # pinned protocol adapters, extension schemas
  runtime/                      # AgentRuntime, AgentFactory, TurnManager
  sessions/                     # registry, lifecycle, store, metadata
  events/                       # normalized events, bus, persistence, projections
  permissions/                  # policy, grants, inheritance, approval router
  execution/                    # existing tools + workspace/terminal/sandbox adapters
  mcp/                          # session connections, trust, registry
  subagents/                    # existing remoteAgent.ts + acpSubagent, result/handle adapters
  orchestration/                # task graph, scheduler, integration
  verification/                 # profiles, reports, remediation
  observability/                # audit, metrics, usage, redaction
  coding/runCodingTask.ts        # preserve existing consumer
  cli/acp.ts                    # existing command
  cli/chat.ts                   # compiled config factory integration
  cli/acpClient.ts              # optional debug command
```

Do not create empty abstractions just to match this tree. Keep package exports intentional, avoid cyclic dependencies and share only contracts across layers.

## 18. Implementation roadmap and acceptance criteria

Priority definitions: **P0** = correctness, interoperability or security blocker; **P1** = production readiness; **P2** = optional enhancement. Every phase must preserve passing existing tests and public compatibility, or explicitly document an approved breaking change. Implement in vertical slices and keep the CLI runnable throughout.

```mermaid
flowchart LR
    P0[0 Protocol baseline] --> P1[1 Session runtime]
    P1 --> P2[2 Policy and MCP]
    P2 --> P3[3 ACP server]
    P3 --> P4[4 Durable replay]
    P2 --> P5[5 ACP client]
    P5 --> P6[6 Remote children]
    P4 --> P6
    P6 --> P7[7 Workspaces]
    P7 --> P8[8 Verification]
    P8 --> P9[9 Orchestration]
    P9 --> P10[10 Hardening]
    P3 --> P10
```

### Phase 0 — Audit, pin protocol and establish regression baseline (P0)

**Tasks**

- [ ] Inspect actual Lousho modules and public exports, inventory existing lifecycle, execution, MCP, approvals, hooks, verification, sessions and subagent implementations. Identify reuse and gaps rather than implementing duplicate subsystems.
- [ ] Record current package/Node support, existing dependency versions and lockfile. Run baseline typecheck, lint, unit/integration tests and build using the repository's real commands; record pre-existing failures.
- [ ] Pin an exact official ACP SDK version and corresponding stable schema revision. Record source commit/tag, schema hash and compatibility targets. Select unstable features explicitly and keep a separate matrix.
- [ ] Generate machine-readable protocol coverage inventory: method/update, direction, required/optional/unstable, capabilities, current handler, target handler, test, status and fallback.
- [ ] Decide whether to keep the current transport behind an adapter or migrate to official SDK immediately; use parity tests. New SDK code uses typed handlers, preferably fluent APIs if available.
- [ ] Extend `src/acp/serveAcp.test.ts` using existing PassThrough fixtures; add deterministic fake model/tool and subprocess fixtures.
- [ ] Pin ACP TCK revision compatible with target schema; run baseline and record pass/fail/not applicable/not exercised. Define CI commands and limitations.

**Acceptance:** reproducible baseline; versioned coverage matrix; no undocumented assumptions about feature stability; architecture ADRs; existing public interfaces recorded. No claim of full conformance yet.

### Phase 1 — Session runtime and factory (P0)

- [ ] Extract session lifecycle/registry and runtime-neutral turn handles from `serveAcp.ts` as needed; retain facade.
- [ ] Implement opt-in agent factory and dedicated per-session agent construction; keep shared-agent compatibility for `runCodingTask()` and existing SDK callers.
- [ ] Compile CLI config once in `src/cli/chat.ts`; update `src/cli/acp.ts` to build per-session agents with session cwd and immutable configuration.
- [ ] Bind cwd, ownership, read/write roots, model state, tools and lifetime signal; do not mutate global process cwd.
- [ ] Add turn lock, configuration transition lock, cancellation propagation and resource ownership/disposal. Separate borrowed shared resources from owned resources.
- [ ] Implement basic normalized events and session projection, including stable IDs and turn correlation.
- [ ] Add transaction/rollback on failed factory creation and concurrent close.

**Acceptance:** two sessions with different roots and configurations operate independently; concurrent prompt behavior is deterministic; cancel/close resolves pending work; repeated close has no harmful effect; existing SDK and CLI tests remain green.

### Phase 2 — Permission engine and session MCP (P0)

- [ ] Reuse or extend the current permission engine into canonical action/resource checks and policy intersection. Implement scoped approval grants for allow/reject once and always.
- [ ] Bind approvals to request, session and turn; test stale response, policy changes, revocation, cancellation and denial.
- [ ] Separate behavior modes from authority. Prevent client configuration and child agents from elevating hard restrictions.
- [ ] Implement per-session MCP transport conversion, trust validation, tool naming, discovery, connection ownership, reconnect and cleanup.
- [ ] Filter environments and credentials; implement central redaction for logs/events/errors/transcripts. Authorize executable paths and endpoint destinations before launch/connect.
- [ ] Establish initial enforced subprocess boundary for untrusted agents, or explicitly disable autonomous/untrusted external execution until the boundary exists.

**Acceptance:** scoped approvals cannot authorize unrelated commands/files; denied MCP process never starts; two MCP sessions cannot access one another's tools/credentials; no credential leakage in fixtures; cancellation/close leaves no owned resources. Security tests are blocking.

### Phase 3 — ACP server feature completion (P0/P1)

- [ ] Finish initialization, version negotiation, implementation metadata, supported auth and capability advertising.
- [ ] Implement mode/config options, model selection where supported and legacy compatibility; atomic model switch or explicit supported failure.
- [ ] Implement supported prompt resource formats, actual model modality capabilities and resource authorization.
- [ ] Expand `UPDATES` to supported plan, tool kind/status, mode/config, command, usage, session info, compaction and child updates. Add schema-validation fixtures per event.
- [ ] Add elicitation form handling, response validation, cancel/decline paths and legacy fallback; add trusted URL auth elicitation only when supported.
- [ ] Implement `createAcpFsTools()` and `createAcpTerminalTools()` with capability checks and session bridge; keep existing local execution intact. Document unsupported FS operations and unsaved-buffer limits.
- [ ] Complete relevant session method handlers using the Session Manager; durable behaviors become available after Phase 4. Do not advertise before implementation is proven.
- [ ] Keep `_lousho.com/*` extensions stable/versioned; document negotiated fallback.

**Acceptance:** mandatory applicable server protocol tests pass against pinned stable release; optional features advertise only actual support; a generic ACP client can create, prompt, cancel, approve and configure a session without private extensions. No stdout contamination.

### Phase 4 — Durable session history and replay (P0/P1)

- [ ] Extend FileSessionStore/SqliteStore using existing interfaces where practical; add versioned metadata, event history and artifact references. Preserve existing transcripts and migrate safely.
- [ ] Implement durable load, resume, close, listing, deletion and optional fork according to exact pinned method semantics and capability status.
- [ ] Restore cwd/model/mode/agent version and current authorized MCP config. Validate ownership and policy; do not restore revoked grants or expired secrets.
- [ ] Replay historical messages and tool lifecycle with correct ordering and identifiers; preserve user-facing history across compaction; skip system secrets and live-only requests.
- [ ] Add crash recovery, atomic writes/transactions, replay cursor deduplication and exclusive attach leases where needed.
- [ ] Document memory-store limits, retention, migration and deletion behavior.

**Acceptance:** restart process and load a real durable session; resume without historical replay in v1; replay reproduces supported UI history; compacted model context does not erase UI history; missing/corrupted sessions produce safe errors; cross-owner access denied.

### Phase 5 — ACP client and external process supervision (P0/P1)

May be developed in parallel with Phases 3–4 after session and permission contracts stabilize.

- [ ] Create `src/acp/client/` using official SDK and typed connection adapter. Implement capability negotiation and supported session/turn/config/auth operations.
- [ ] Implement subprocess supervisor with executable registry, sanitized env, stdio framing, stderr redaction, startup/turn/shutdown deadlines, exit cleanup and bounded queues.
- [ ] Implement inbound permission, filesystem, terminal and elicitation handlers through the same policy layer.
- [ ] Normalize streamed ACP events and stop reasons; distinguish remote session/process IDs and local IDs.
- [ ] Add optional debug CLI and loopback fake server. Verify actual registry adapters/installations for Claude Code, Codex, Gemini CLI and OpenCode; document auth prerequisites and supported capabilities by tested version.
- [ ] Test subprocess exits before initialization, mid-prompt, mid-approval and after a write; avoid unsafe retry.

**Acceptance:** fake server exercises bidirectional requests during a prompt without deadlock; cancellation terminates owned process tree within configured grace limits; at least three independently implemented ACP agents pass real smoke tests before production claim, with unsupported/unavailable credentials reported explicitly. No external agent security claims without enforced isolation tests.

### Phase 6 — Structured ACP remote subagents (P0/P1)

- [ ] Implement `acpSubagent()` over `defineRemoteSubagent` and retain backward-compatible text result behavior at public boundaries if needed.
- [ ] Add structured result envelope, persistent/ephemeral handles, child task identity, event forwarding, artifacts, error/usage metadata and measured verification fields.
- [ ] Implement parent-to-child effective authority intersection, budget propagation, nesting/concurrency limits and parent cancellation.
- [ ] Support child follow-up in the same session, and negotiated child-session UI updates with a generic fallback.
- [ ] Track actual workspace changes independently from claimed results.

**Acceptance:** native Lousho parent delegates to an external child, receives bounded summary plus artifact references, resumes the child, handles approval and cancels it; nested event IDs do not collide; failed child is not reported as completed; no privilege escalation.

### Phase 7 — Workspaces, checkpoints and integration (P1)

- [ ] Implement workspace handles and local/worktree/container providers as appropriate. Preserve user dirty changes and explicit base commit identity.
- [ ] Allocate separate worktrees for parallel write tasks; use sandboxed processes for untrusted code and restrict credentials/egress.
- [ ] Capture actual diffs and checkpoints including untracked relevant files; protect secrets/ignored paths; support safe restoration and retention.
- [ ] Implement integration workspace, conflict detection, scope validation and authorized merge workflow. No automatic push or destructive reset.
- [ ] Track resources, ports, processes, test databases and temporary files; retain failed work for recovery when configured.

**Acceptance:** two isolated tasks edit different scopes and integrate; overlapping writes surface conflicts; user changes remain intact; sandbox adversarial tests verify actual boundaries; checkpoint restore is tested and documented as unable to undo external side effects.

### Phase 8 — Verification and remediation (P1)

- [ ] Promote existing `--verify` profile into independent verification coordinator; use session cwd/workspace and reuse existing test execution code.
- [ ] Add configurable mandatory/optional checks with deadlines, baseline evidence and report artifacts. Validate diff scope, build, typecheck, lint, tests, security scan and acceptance criteria as applicable.
- [ ] Separate ACP stop reason from engineering task outcome. Unknown, skipped or unavailable required checks never become a pass.
- [ ] Add bounded remediation loop with budget, issue feedback and independent rerun; guard against weakening tests/verification config.
- [ ] Verify final integrated revision, not only child revisions. Require explicit review when configured.

**Acceptance:** deliberately broken implementation cannot receive `completed_verified`; missing required tools/checks return blocked or unverified; baseline failures are distinguished; remediation stops at configured cap; results link to actual command/test evidence.

### Phase 9 — Multi-agent task orchestration (P1/P2)

- [ ] Add task graph, validation, scheduler, agent selector, durable task state and bounded concurrency/budget management.
- [ ] Add explicit task dependencies, scoped ownership, handoff artifacts, persistent child communication and failure/dependency policy.
- [ ] Add deterministic integration and verification handoffs; support model-assisted task proposal without trusting it to enforce dependencies.
- [ ] Expose orchestration and Agent Window projections through SDK/CLI and compatible ACP updates/extensions; do not require a new graphical UI for core release.
- [ ] Implement a reference engineering-team workflow: contract → backend/frontend → integration → QA/security → remediation or review.

**Acceptance:** independent tasks run concurrently; dependent tasks wait; cycles rejected; conflicting write scopes prevented or coordinated; failing dependencies block dependents; cancellation releases all owned children; final outcome based on integrated evidence.

### Phase 10 — Hardening, observability, release (P0/P1)

- [ ] Run pinned ACP TCK and inspect requirement coverage; add hand-written fixtures for gaps, especially optional/unstable features and client-side behavior. Do not interpret not-exercised as passed.
- [ ] Test actual ACP client/server compatibility across supported OS and agents; capture tested versions and auth limitations.
- [ ] Add load, fuzz/property, crash, cancellation, cleanup, security and long-running session tests. Measure limits and document supported resource envelope.
- [ ] Implement structured telemetry and audit with redaction, opt-in export, retention and no required external telemetry service. Collect latency, tool/approval counts, error rates, verification success and measured usage/cost where available.
- [ ] Document all capabilities and limitations in `docs/acp.md`; regenerate `llms.txt` (`npm run docs:llms`), update CHANGELOG and `api/index.api.md` (`npm run api:update`) after checking actual repo commands. Document migration, example configs, troubleshooting and external agent registry setup.
- [ ] Review dependencies, licenses, secret handling, packaging and supported Node/OS matrix. Provide release notes and rollback strategy.

**Acceptance:** release gates in Section 20 met; no known critical security defects; no unjustified conformance claims; backward compatibility proven or approved migration documented.

## 19. Testing and evaluation matrix

Use deterministic fake models for CI reliability. Live external model calls are separate integration jobs with credentials, cost limits and explicit skip status. Test all capability combinations, including no optional capabilities. Use timeouts and deterministic fake clocks for races where appropriate.

| ID | Scenario | Expected result | Priority |
|---|---|---|---|
| ACP-01 | Initialization and unsupported protocol version | Spec-correct negotiation or failure | P0 |
| ACP-02 | Invalid JSON, malformed frames, unknown methods | Correct errors; bounded resource use | P0 |
| ACP-03 | Unadvertised capability | Never invoked; safe fallback | P0 |
| ACP-04 | Streamed message/tool updates | Schema-valid, stable IDs, ordered lifecycle | P0 |
| ACP-05 | Prompt and cancellation | Spec-correct final response/cleanup | P0 |
| ACP-06 | Config/mode/model change during active turn | Reject/defer safely, no lost context | P0 |
| ACP-07 | Unsupported prompt media/resource | Accurate error or documented fallback | P1 |
| ACP-08 | Elicitation accept/decline/cancel/invalid data | Correct state transition | P1 |
| SES-01 | Concurrent independent sessions | No cwd, tool, model or state cross-talk | P0 |
| SES-02 | Concurrent prompts and close race | No interleaving or resource leak | P0 |
| SES-03 | Partial factory startup failure | Owned resources rolled back | P0 |
| SES-04 | Restart and durable load | Correct ordered replay | P0 |
| SES-05 | Resume | Correct attach semantics, no unauthorized replay | P1 |
| SES-06 | Cross-owner list/load/delete | Denied without leaking metadata | P0 |
| SES-07 | Context compaction | UI history preserved | P1 |
| SEC-01 | Always approve read or safe command, then unrelated call | No implicit authorization | P0 |
| SEC-02 | Late or duplicate approval | Cannot authorize another call | P0 |
| SEC-03 | Path traversal, symlink escape, Windows path variants | Actual access denied | P0 |
| SEC-04 | Shell injection, nested process, dependency script | Enforced boundary remains intact | P0 |
| SEC-05 | Child requests broader permission | Denied by effective policy | P0 |
| SEC-06 | Malicious repo/MCP/tool output requests privilege | Cannot expand authority | P0 |
| SEC-07 | Secrets in env, headers, streamed error, replay | Redacted or never exposed | P0 |
| MCP-01 | Duplicate tool names in separate sessions | Collision-safe isolation | P0 |
| MCP-02 | Unauthorized stdio command or HTTP endpoint | No spawn/connect | P0 |
| MCP-03 | Startup/disconnect/reconnect failure | Bounded recovery and clean state | P1 |
| CLI-01 | Existing `runCodingTask()` and CLI | Existing behavior preserved | P0 |
| REM-01 | Inbound request while prompt pending | No deadlock | P0 |
| REM-02 | Subprocess exit after partial write | Inspect state; no blind retry | P0 |
| REM-03 | Cancel during nested approval/terminal | Pending work settled and owned processes reclaimed | P0 |
| REM-04 | Terminal truncation/ID collision | Correct isolation and output metadata | P0 |
| REM-05 | Persistent child follow-up | Correct retained context and identity | P1 |
| REM-06 | Three real agent implementations | Tested matrix with actual limitations | P1 |
| WRK-01 | Existing dirty checkout | User changes preserved | P0 |
| WRK-02 | Parallel patches with conflict | Explicit conflict and safe integration | P1 |
| WRK-03 | Restore checkpoint | Correct files, no claim of external rollback | P1 |
| VER-01 | Agent claims success but tests fail | Not verified | P0 |
| VER-02 | Required check skipped or unavailable | Not verified | P0 |
| VER-03 | Baseline failure | Explicit classification | P1 |
| VER-04 | Remediation budget exhausted | Bounded stop and evidence | P0 |
| ORC-01 | Cyclic or invalid task graph | Rejected | P0 |
| ORC-02 | Failed dependency or overlapping writes | Block or coordinate correctly | P1 |
| ORC-03 | Parent cancellation | Descendants stop, unrelated sessions unaffected | P0 |
| OPS-01 | Sustained load, output flood, orphan process | Bounded resources and cleanup | P0 |
| OPS-02 | Crash during persistence | Recover consistent state or explicit failure | P1 |

### Harness evaluation

Maintain a reproducible headless benchmark suite: repository exploration, bug fix, new feature, tests, multi-file refactor, dependency failure, permission denial, multi-agent integration and adversarial prompt injection. Pin repository revisions and acceptance tests; measure verified task success, false success, introduced regressions, unrelated edits, scope violations, tool recovery, latency, cost/usage, cancellation latency and resource leaks. Compare against the pre-change Lousho baseline. Define numeric targets after measuring representative hardware/models; do not invent performance claims.

## 20. Release strategy and definition of done

| Milestone | Required scope | Release claim |
|---|---|---|
| R0 Foundation | Phases 0–2 | Isolated session runtime and scoped authorization |
| R1 ACP server | Phases 0–4 + relevant hardening | Conformance to pinned stable v1 requirements, published optional matrix |
| R2 External agents | R0 + Phases 5–6 and applicable persistence | Bidirectional ACP and structured remote subagents, tested agent matrix |
| R3 Verified coding workflows | R2 + Phases 7–8 | Isolated workspace integration and evidence-based completion |
| R4 Orchestration | R1–R3 + Phases 9–10 | Production-oriented multi-agent platform with documented boundaries |

**Blocking release gates**

- [ ] Existing public SDK/CLI compatibility tests pass; approved exceptions have migration docs.
- [ ] All applicable mandatory requirements of the pinned ACP version pass; optional and unstable capabilities have individual status and tests.
- [ ] No untested required feature is called conformant. TCK reports and supplemental fixtures are retained in CI artifacts.
- [ ] All P0 security, cancellation, concurrency, lifecycle and resource ownership tests pass for the release scope.
- [ ] No unresolved critical/high security finding without explicit risk disposition; untrusted autonomous operation disabled if isolation is inadequate.
- [ ] Advertised capabilities match actual implementations and negotiated support.
- [ ] Real interoperability smoke tests pass for claimed external agents; unavailable credentials/adapters explicitly listed.
- [ ] No required verification check can be bypassed into `completed_verified`.
- [ ] Docs, API declarations, examples, compatibility matrix, changelog and migration notes updated.
- [ ] Release build, package installation, CLI smoke and rollback/migration checks pass.

### Definition of done for each implementation PR

The PR identifies phase and requirement IDs, explains architectural decisions, includes focused tests, passes repository checks, preserves backward compatibility, documents changed behavior and discloses unverified or blocked aspects. Review includes security/authority changes and lifecycle ownership. Do not merge unrelated refactors merely to satisfy a proposed module tree.

## 21. Implementation-agent handoff instructions

Use this document as the target specification, not as proof the code already conforms. Begin at Phase 0. Read actual repository instructions and architecture; report conflicts with this plan before making incompatible changes. Split work into dependency-aware PRs. Reuse existing code and public interfaces, prefer small tested changes, and implement all applicable acceptance criteria. Parallelize only independent work with explicit file ownership. Keep a machine-readable coverage and task ledger. Never fabricate successful tests, external compatibility, security isolation or performance results. Do not disable verification or weaken tests to mark a phase complete. If credentials or external agents are unavailable, implement deterministic fixtures and mark the real integration check blocked. Do not publish packages, push branches or deploy without authorization.

## 22. References and verification limits

- ACP specification and versioned schema: https://agentclientprotocol.com/ and https://github.com/agentclientprotocol/agent-client-protocol
- Official TypeScript SDK and entrypoint distinctions: https://github.com/agentclientprotocol/typescript-sdk
- TypeScript library documentation and fluent API: https://github.com/agentclientprotocol/agent-client-protocol/blob/main/docs/libraries/typescript.mdx
- ACP Test Compatibility Kit: https://github.com/agentclientprotocol/acp-tck
- ACP agent registry: https://github.com/agentclientprotocol/registry
- Architectural references: https://github.com/zed-industries/zed, https://github.com/anomalyco/opencode, https://github.com/voideditor/void, https://github.com/eclipse-theia/theia

The official SDK documentation checked for this revision distinguishes stable v1, unstable v1 and preview v2 entrypoints; the exact dependency/schema pin must be chosen and recorded against the repository in Phase 0. The TCK can exercise a stdio agent and report requirement outcomes, but does not replace application-level security, client, integration or verification tests. No Lousho source was inspected or modified for this planning document. Interfaces, module names, milestones and diagrams are proposed design decisions. Mermaid diagrams are source blocks, not rendered screenshots; they have been structurally checked, not validated in a Mermaid renderer.
