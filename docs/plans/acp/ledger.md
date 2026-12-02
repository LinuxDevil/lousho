# ACP plan coverage ledger

Status: exists / partial / missing / conflict. Source: Phase 0 audit (2026-12-02).

## ACP server, transport, runtime

| ID | requirement | status | evidence | reuse note |
|---|---|---|---|---|
| S3-01 | Pinned official ACP SDK + schema | missing | package.json | Hand-rolled JSON-RPC in serveAcp.ts |
| S3-02 | initialize negotiation, agentInfo, capabilities | partial | src/acp/serveAcp.ts:118-123 | Hardcoded v1, clientCapabilities ignored |
| S3-03 | authenticate / authMethods | partial | serveAcp.ts:121 | `authMethods: []`, authenticate → -32601 |
| S3-04 | session/new | partial | serveAcp.ts:170-175 | Ignores cwd and mcpServers |
| S3-05 | session/prompt | exists | serveAcp.ts:296-342 | Busy session → -32600 |
| S3-06 | session/cancel | exists | serveAcp.ts:128,149-158,333-336 | |
| S3-07 | session/load | missing | serveAcp.ts:120 | FileSessionStore/SqliteStore reachable via `store` |
| S3-08 | list/resume/close/delete/fork | missing | serveAcp.ts:117-126 | session/sessionFork.ts |
| S3-09 | set_config_option / set_mode / model | missing | — | chat.ts:76 `buildAgent` |
| S3-10 | message/thought/tool updates | partial | serveAcp.ts:80-87 | tool kind always `other` |
| S3-11 | plan/mode/commands/usage/session info updates | missing | serveAcp.ts:80-87,181 | |
| S3-12 | prompt content blocks | partial | serveAcp.ts:90-100 | embedded/image/audio dropped silently |
| S3-13 | request_permission scoped grants | partial | serveAcp.ts:69-72,191-203 | no allow_always/reject_always |
| S3-14 | fs/* client capability | missing | docs/acp.md:104 | |
| S3-15 | terminal/* client capability | missing | docs/acp.md:104 | |
| S3-16 | elicitation | missing | serveAcp.ts:206-211,237 | ask_question fallback exists |
| S3-17 | `_lousho.com/*` extensions | exists | serveAcp.ts:122,267-270,302-330 | unversioned payloads |
| S3-18 | unknown methods handled | exists | serveAcp.ts:353-380 | |
| S3-19 | protocol-specific errors | partial | serveAcp.ts:98,105,165,299 | |
| T-01 | NDJSON stdio, stdout protocol only | exists | src/cli/acp.ts:67-76 | no stderr redaction |
| T-02 | bidirectional async dispatch | exists | serveAcp.ts:345-362 | |
| T-03 | frame/queue bounds, backpressure | missing | serveAcp.ts:365-381 | |
| T-04 | request correlation, duplicate ids | partial | serveAcp.ts:150-152,352 | |
| T-05 | EOF settles pending + aborts | partial | serveAcp.ts:384-400 | |
| T-06 | compatibility fixtures | missing | serveAcp.test.ts | reuse PassThrough harness |
| R-01 | AgentFactory / session context | done (1a) | src/acp/sessionContext.ts | additive overload |
| R-02 | shared-agent compat for runCodingTask | exists | runCodingTask.ts:37,55 | |
| R-03 | compile CLI config once, per-session agents | missing | cli/acp.ts:66, chat.ts:76-88 | |
| R-04 | per-session cwd without process.chdir | missing | cli/acp.ts:58, codingAgent.ts:35 | createCodingAgentConfig({root}) |
| R-05 | reject cwd/MCP in shared mode | done (1a) | serveAcp.ts workspaceOf | session mcpServers still rejected with -32602 in factory mode; replace when Phase 2B lands |
| R-06 | owned vs borrowed resources | done (1a) | sessionContext.ts OwnedResources | |
| R-07 | AgentRuntime API | missing | serveAcp.ts:112-388 | extract turn/relay/permit/signIn |
| R-08 | session lifetime signal | missing | serveAcp.ts:300 | |
| R-09 | one active prompt per session | exists | serveAcp.ts:299 | |
| R-10 | config transition lock | missing | — | |
| R-11 | normalized events, stable ids | partial | serveAcp.ts:9,301 | |
| R-12 | session state machine | missing | serveAcp.ts:37-42 | |
| R-13 | approvals isolated per session | done (1a) | serveAcp.ts approvalsOf | factory: own store; shared: per-session membership guard |
| C-01 | ACP client + supervisor | missing | src/acp | runCodingTask loopback as fake client |
| C-02 | `lousho acp-client` debug CLI | missing | bin/lousho.js:75 | |
| C-03 | remote subagents over ACP | missing | subagents/remoteAgent.ts:97 | RemoteSubagent marker |

## Subagents, workspaces, verification, orchestration, observability

| ID | requirement | status | evidence | reuse note |
|---|---|---|---|---|
| S11-1 | acpSubagent adapter | missing | src/subagents/remoteAgent.ts:38 | build as RemoteSubagent like piAgent |
| S11-2 | legacy text adapters keep working | exists | subagents/types.ts:64 | add structured result alongside |
| S11-3 | structured RemoteSubagentResult | missing | remoteAgent.ts:77-91 | map SessionTurnSummary + WorkspaceVerificationReport |
| S11-4 | RemoteSubagentHandle | missing | withSubagents.ts:331 | backgroundTasks.ts:182 |
| S11-5 | ephemeral + persistent children | exists | taskSessions.ts:13,116 | reuse TaskSessions |
| S11-6 | child task carries criteria/scopes/budget/policy | partial | withSubagents.ts:257 | |
| S11-7 | internal child ids vs remote ids | partial | taskSessions.ts:131 | no connection generation yet |
| S11-8 | forward child events | partial | delegation.ts:270-280 | remote children forward usage/pauses only |
| S11-9 | ACP child-session updates | missing | serveAcp.ts | fallback via task tool progress |
| S11-10 | bounded summary + artifact refs | partial | withSubagents.ts:207-251 | |
| S11-11 | max nesting depth | exists | subagentRuntime.ts:112-121 | |
| S11-12 | max children / concurrency | partial | backgroundTasks.ts:82,95 | |
| S11-13 | aggregate budgets to children | partial | runUsage.ts:186, budget.ts:14 | limits not passed down |
| S11-14 | no delegation cycles | partial | depth only | |
| S11-15 | child authority ≤ parent | conflict | withSubagents.ts:313, piAgent.ts:11-20 | refuse remote child when parent restricted |
| S11-16 | cancel propagates | exists | delegation.ts:220, backgroundTasks.ts:196-212 | |
| S11-17 | child failure explicit | exists | withSubagents.ts:293 | `length` treated as success |
| S11-18 | independent per-child diff/verification | missing | gitWorkspaceFingerprint.ts:16 | |
| S12-* | native harness tools, budgets, compaction, progress guard | exists | execution/*, tools/*, context/* | shell not wired into coding agent; no code intelligence |
| S12-9 | completion never auto-success | partial | serveAcp.ts:320-327 | ACP path only |
| S13-1 | workspace handles | missing | codingAgent.ts:36 | src/workspaces is the product workspace; use another name |
| S13-2 | never reset/stash user changes | exists | — | |
| S13-3 | worktree/container providers | missing | security/sandbox.ts:304 | |
| S13-4 | base revision + change manifest | partial | gitWorkspaceFingerprint.ts, checkpoints.ts:112-120,404 | |
| S13-5 | snapshots, protect secrets | partial | checkpoints.ts:18-46 | |
| S13-6 | integration + conflict detection | missing | codingAgent.ts:105 | |
| S13-7 | checkpoint restore | exists | checkpoints.ts:324 | |
| S13-8/9 | resource ownership, retention/export | missing/partial | checkpoints.ts:136-143 | |
| S14-1 | verification independent of prompt result | exists | serveAcp.ts:264-304 | |
| S14-2 | trusted argv checks | exists | execution/verifyWorkspace.ts:5-24 | |
| S14-3 | VerificationProfile shape | conflict | verifyWorkspace.ts:17-24 | keep argv form, add fields as version 2 |
| S14-4 | skipped/cancelled statuses | partial | verifyWorkspace.ts:31,143 | |
| S14-5 | unavailable check never passes | exists | verifyWorkspace.ts:137,153 | |
| S14-6 | baseline checks, pre-existing vs introduced | missing | serveAcp.ts:307-310 hook point | |
| S14-7 | diff vs write-scope check | missing | — | |
| S14-8 | evidence with log refs | partial | verifyWorkspace.ts:27-40 | |
| S14-9 | test counts, acceptance criteria linkage | missing | goals/contract.ts | |
| S14-10 | bounded remediation | exists | verifyWorkspace.ts:139-166 | |
| S14-11 | guard against weakening tests/config | partial | workspaceVerificationReadiness.ts:42-53, codingAgent.ts:46 | test/config files editable |
| S14-12 | restricted check env | partial | verifyWorkspace.ts:88-92 | host, not sandbox |
| S14-13 | TaskOutcome names | conflict | runCodingTask.ts:27 | keep shipped names, map in docs |
| S14-14 | headless verified task API | exists | coding/runCodingTask.ts:35 | |
| S14-15 | integrated final verification | missing | — | |
| S15-1..6 | task graph, scheduler, selection, leases, integration, graph validation | missing | flows/FlowExecutor.ts, execution/runLease.ts | reuse runLease, flowCheckpoint |
| P10-obs | telemetry, audit, redaction | partial | execution/otel.ts, permissions.ts:84, scrubSecrets.ts:42 | no unified audit log; remote child text not redacted |

## Permissions, security, MCP, execution providers

| ID | requirement | status | evidence | reuse note |
|---|---|---|---|---|
| S5.1-a | validate → policy → ask → recheck → boundary → audit | partial | execution/toolCallExecution.ts:166-230, permissions.ts:417-484 | no canonical resource, no recheck after approval |
| S5.1-b | MCP/peer content untrusted | partial | McpToolLoader.ts:299-318 | results not marked untrusted |
| S5.2-a | PermissionGrant (scope, policyVersion, expiry) | missing | permissions.ts:31,65-79 | build on PermissionRule |
| S5.2-b | allow_always not keyed by tool name only | partial | approvalPolicies.ts rememberedApproval, ApprovalGate.ts:142 | never expose once({per:'tool'}) as allow_always |
| S5.2-c | reject_always scoped | missing | serveAcp.ts:69-72 | |
| S5.2-d | approval expiry | exists | approvalTtl.ts, ApprovalGate.ts:32,104 | |
| S5.2-e | recheck policy after approval / edited args | conflict | resume.ts:969-978, 495-507 | re-run checkPermission + guardrails on final args |
| S5.2-f | hard deny beats approval/bypass | exists | permissions.ts:212-273 | weakened by S5.2-e |
| S5.2-g | session persistence default | exists | ApprovalGate.ts:142 | |
| S5.2-h | child authority intersection | conflict | delegation.ts:225-228, permissions.ts:296-307 | deny-wins union, stricter mode |
| S5.2-i | approvals bound to request/turn/resource | partial | InMemoryApprovalStore, ApprovalGate.ts:58-65,421 | add turnId + args hash |
| S5.2-j | structured denial | exists | resume.ts:786,955 | |
| S5.2-k | behavior modes ≠ permission modes | partial | permissions.ts:118,171, AgentSession.ts:614 | |
| S5.3-a | path canonicalization, root enforcement | exists | tools/workspace/paths.ts, NodeWorkspace.ts:86,260 | |
| S5.3-c | process limits + group cleanup | partial | nodeProcess.ts, security/sandbox.ts:92-200 | docker output unbounded |
| S5.3-d | env filtering | exists | security/commandEnv.ts | MCP stdio does not use it |
| S5.3-e | central redaction | partial | scrubSecrets.ts | transcripts/ACP output/MCP stderr not redacted |
| S5.3-f | credentials outside child env | exists | credentialBroker.ts, sandboxEgress.ts | |
| S5.3-g | sandbox for untrusted external agents | partial | security/sandbox.ts:304 | |
| S5.3-h | trust gate for MCP/agent binaries | missing | loadAgentDir.ts:654,687, cli/acp.ts:58 | |
| S6-a | SessionMcpManager | missing | mcp connect.ts, agentMcp.ts:69-133 | wrap connectMcp per session |
| S6-b | ACP session/new mcpServers honoured | missing | serveAcp.ts:170 | map to McpStdio/HttpServerSpec |
| S6-c | advertise only supported transports | partial | connect.ts:4-5 | no SSE |
| S6-d | reject duplicate names | conflict | connect.ts:379-381 | reject |
| S6-e | per-session tool registry | missing | createAgent.ts:1016-1081 | |
| S6-f | env/header limits, caps | partial | connect.ts:178 | route stdio env through commandEnv |
| S6-g | no tools after failed connect; close on session end | partial | connect.ts:87-110,331 | |
| S6-h | MCP approval default always | exists | McpToolLoader.ts:39-56 | |
| S9-a | Workspace/TerminalProvider | partial | workspace/types.ts:54-146 | add TerminalProvider |
| S9-b | createAcpFsTools / createAcpTerminalTools | missing | — | build on FsProvider/ShellProvider |
| S9-c | terminal ids bound + cleanup | missing | nodeProcess.ts | |

## Decisions taken from the audit

1. Keep the custom transport in `src/acp/serveAcp.ts` (ADR-002) until parity tests exist; add the SDK only for types/schema.
2. Keep shipped `TaskOutcome` names and the argv verification profile; extend additively.
3. Dev workspaces go under `src/execution/` or a new `src/devWorkspace/`, never `src/workspaces/`.
4. Security conflicts S5.2-e, S5.2-h, S6-d, R-13 are fixed in Phase 2 as safety fixes.

## Sessions, persistence, events, replay

| ID | requirement | status | evidence | reuse note |
|---|---|---|---|---|
| P7-01 | session event envelope (id, sessionId, turnId, source…) | partial | execution/agentEvents.ts:57-76 | wrap existing event, keep public `seq`/`v` |
| P7-02 | event families (file-change, verification, turn, child lifecycle) | partial | agentEvents.ts:496-530 | |
| P7-03 | no fabricated thoughts | exists | agentEvents.ts:118-130 | |
| P7-04 | durable append-only event log | missing | session/sessionStore.ts:41 | reuse workspaces/runtime runEvents ledger shape |
| P7-05 | UI history survives compaction | conflict | AgentSession.ts:851, context/compaction.ts:497 | event log is UI history; transcript stays model context |
| P7-06 | session metadata record | missing | storage/sqlite/migrations.ts:13-18 | reuse checkpoint field shapes |
| P7-07 | atomic persistence, crash recovery | partial | sessionStore.ts:155-189, sqlite/stores.ts:107 | KV has no CAS |
| P7-09 | session/load replay | missing | serveAcp.ts:120-125 | build from transcript + UPDATES map, synthesize ids |
| P7-10 | replay excludes approvals/system prompts | partial | AgentSession.ts:1344-1370 | |
| P7-11 | session/resume | missing | AgentSession.ts:626,762 | agent.session({id,store}) + load() |
| P7-12 | session/list scoped | missing | sessionStore.ts:41-58 | add optional list() |
| P7-13 | session/close | missing | serveAcp.ts:108,170 | abort + discardPending + delete entry |
| P7-14 | session/delete | partial | sessionStore.ts:47, AgentSession.ts:872 | |
| P7-15 | fork | partial | AgentSession.ts:916-962, execution/fork.ts:41 | ACP missing |
| P7-16 | memory store limits; loadSession only when durable | exists | sessionStore.ts:60-70 | |
| P7-17 | file/SQLite restoration proven | partial | session/durableSession.test.ts | |
| C12-03/04 | budgets, unknown usage ≠ 0 | exists | execution/budget.ts, models/usage.ts | serveAcp sends no usage_update |
| C12-05 | model switch at safe boundary | missing | cli/chatRepl.ts:257 | |
| C12-06 | mode/config persisted + exposed | partial | AgentSession.ts:607-618 | cap restored mode at policy ceiling |

Conflicts: C1 compaction overwrites history (→ separate event log); C2 per-run seq (→ session sequence in envelope); C3 owner in memory (→ persist owner); C4 mode not saved (→ persist, cap on restore); C5 KV no CAS (→ gate capability by backend).

## Phase 1b follow-ups

- **Defect, moved to Phase 3 (ACP server owns `src/acp`):** a rejected or cancelled permission emits `tool_call_update failed "Cancelled."` from `permit`, then `streamResolve({approved:false})` re-emits `in_progress` and `failed "Tool execution was rejected by the reviewer"` for the same call. Status goes backwards and the cancel reason is overwritten. Fix: one terminal update per tool call.
- Approval requests (`session/request_permission`) do not carry the turn id in `_meta` yet.

## Phase 2 follow-ups

- **Phase 3:** bind approvals to the ACP turn. Add `turnId?: string` to `ApprovalBinding`, send it from the ACP layer, and test that a response to a request from a cancelled or finished turn is refused (S5.2-a).
- **Phase 3:** the ACP layer always sends `binding` on approval decisions.
- **Open, 2A:** `permissionPolicyVersion` hashes `String(rule.when)`, so closure state changes do not change the version. Denies are rechecked anyway; only remembered grants are affected.
- **Open, 2A:** permission layers are tracked by array identity (WeakMap); a copy of `runtime.permissions` falls back to first-match.
- **Open, 2A:** `remoteAgent.ts` creates pauses without a binding.
- **Open, 2B by design:** a trusted interpreter with args (`node <ws>/x.js`), a client `PATH` reaching `#!/usr/bin/env`, extra code-loading env vars, and grandchild processes not killed on session close. Adversary tests track these as `test.fails`.
