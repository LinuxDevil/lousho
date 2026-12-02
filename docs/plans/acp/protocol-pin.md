# ACP protocol pin (Phase 0)

Recorded 2026-12-02 against repo HEAD `9a881451` (branch `feat/acp-master-plan`). The dependency is **not** added to `package.json` yet.

## Pinned package

| Field | Value |
|---|---|
| Package | `@agentclientprotocol/sdk` |
| Version | `2.7.0` (exact, no range) |
| Published | 2026-11-14T15:40:04Z (18 days old at pin time) |
| Why not newer | `latest` is `2.12.0` (2026-11-24). `2.8.0` (2026-11-18T12:52Z) was 13.8 days old at pin time, under the 2-week rule. |
| Source repo | https://github.com/agentclientprotocol/typescript-sdk |
| Tag / commit | `v2.7.0` -> `b93e77b1de8f6a94475215b3f4d57c30ecaa42f5` |
| Tarball shasum (sha1) | `1958eabdc679833cdd429f507849cba10f697635` |
| Tarball integrity | `sha512-oXdQq0plWv3iOg01zJghNZRSuyWeMYxOgWIaSdwg1BZe2ZAC9LRhNDi023lNYxXq1zVIpQjIp8P6AfsxpvxF6g==` |
| ACP protocol version | `PROTOCOL_VERSION = 1` (v1 entrypoints) |

The SDK repo vendors the schema under `schema/` and regenerates types with `scripts/generate.js`; the tarball does not record the upstream `agent-client-protocol` schema commit, so the schema is pinned by hash below.

## Bundled schemas (sha256)

| File | sha256 | Methods (`x-method`) |
|---|---|---|
| `schema/v1/schema.json` (normative pin) | `e747a7bec3c02708b70885bf3cccac5c72fa421390dd7e85758fd61e33b1ae21` | 25 |
| `schema/v1/schema.unstable.json` | `768b2b02046b984cd552cdbfe73bc3a487ddd79c5dd05b75d95843d4d8d8e2d9` | 40 (superset) |
| `schema/v2/schema.json` (draft) | `22a631a896e2df061f64f81f3414949d46f1d25151ceb3f74bda2255ad36773d` | not tracked |
| `schema/v2/schema.unstable.json` (draft) | `4fb9c0276f1d94ba8960acb00cffc476810b03abf6498f1e3fc78f1592a80ff6` | not tracked |

Schemas are exported as `@agentclientprotocol/sdk/schema/v1/schema.json` etc.

## Entrypoints

| Import | Surface | Use in Lousho |
|---|---|---|
| `@agentclientprotocol/sdk` | Stable v1 (types, `methods`, `agent()`/`AgentApp`, `client()`/`ClientApp`, `ndJsonStream`, `AgentContext`, `ClientContext`, `SessionBuilder`, `ActiveSession`, `TerminalHandle`) | Default |
| `@agentclientprotocol/sdk/unstable` | Full v1 including unstable features | Only behind an explicit opt-in per feature |
| `@agentclientprotocol/sdk/experimental/v2`, `/experimental/v2/unstable` | v2 draft | Not used (future v2 adapter) |
| `/experimental/nes`, `/experimental/http-client`, `/experimental/ws-client`, `/experimental/server`, `/experimental/node`, `/experimental/mcp-http`, `/experimental/mcp-server` | Experimental transports and MCP bridges | Not used |

2.x removed the legacy v1 connection classes and implementation interfaces; both v1 entrypoints use the app API (`MIGRATION_STABLE_UNSTABLE.md`). An `/unstable` import is not evidence of peer support.

## Compatibility with this repo

| Check | Result |
|---|---|
| Node | Repo `engines.node >=22.19.0` (local v25.2.1). SDK declares no `engines`. OK. |
| Module format | SDK is ESM-only (`"type": "module"`, exports have only `import`/`default`, no `require`). Repo builds `cjs` + `esm` with tsup. The CJS build must either bundle the SDK or rely on `require(esm)` (on by default since Node 22.12, covered by `>=22.19`). No top-level `await` found in `dist/v1/stable/acp.js`. Decide bundle vs external when adding it. |
| TypeScript | Repo TS 5.9.3, `module: ESNext`, `moduleResolution: bundler`: `exports` subpaths and `types` conditions resolve. OK. |
| Peer deps | `zod ^3.25.76 \|\| ^4.0.0` (repo already uses `zod ^3.25.76`): OK. `@modelcontextprotocol/server ^2.4.0` is optional and only needed for `/experimental/mcp-*`; repo uses `@modelcontextprotocol/sdk ^1.31.0`. Do not import those entrypoints. |
| Runtime dependencies | None. |

## Unstable features (v1, not in the stable schema)

Methods:
- `auth/status` (client->agent), `auth/status_update` (agent->client) - `agentCapabilities.auth.status`
- `providers/list`, `providers/set`, `providers/disable` - `agentCapabilities.providers`
- `session/fork` - `sessionCapabilities.fork`
- `session/archive`, `session/unarchive` - `sessionCapabilities.archive`
- `session/status` - `sessionCapabilities.status`
- `session/options` - `sessionCapabilities.options`
- `session/set_title` - `sessionCapabilities.title`
- `mcp/message` (request and notification) - `mcpCapabilities.acp`
- `proxy/initialize`, `proxy/successor` (request and notification) - proxy chains

`session/update` variants: `plan_update`, `plan_removed` (`clientCapabilities.plan`), `prompt_suggestions_update` (`clientCapabilities.session.promptSuggestions`), `subagent_update` (`clientCapabilities.subagents`), `session_message`, `session_message_chunk` (capability not named in the schema description; check before use).

Capabilities: `agentCapabilities.providers`, `sessionCapabilities.{fork,archive,status,options,title}`, `mcpCapabilities.acp`, `clientCapabilities.{subagents,plan}`, `clientCapabilities.session.promptSuggestions`.

Not in v1 at all at this pin: a `session/set_model` method. Model selection goes through `session/set_config_option`.

Selected for Lousho now: **none**. Each unstable feature needs an explicit opt-in row in `protocol-matrix.json` before use.

## ADR-002 recommendation: keep the custom transport behind an adapter, migrate in Phase 3

**Decision: keep `src/acp/serveAcp.ts` as the transport for now, adopt the SDK's types and method constants immediately, and swap the dispatch layer to the SDK app API only after parity tests pass.**

What `serveAcp.ts` is today (400 lines):
- Hand-rolled NDJSON JSON-RPC: `receive()` (`:365`) parses lines, `dispatch()` (`:345`) routes to a `methods` map (`:117`: `initialize`, `session/new`, `session/prompt`) and a `notifications` map (`:127`: `session/cancel`). Unknown requests get `-32601` (`:359`); unknown notifications are ignored (`:353`).
- Agent->client requests with its own correlation (`request()` `:149`, ids `lousho-N`), used only for `session/request_permission` (`:193`).
- `session/update` mapping from SDK events (`UPDATES` `:80`): `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`.
- Lousho extensions: `_lousho.com/verification` (`:268`), `_lousho.com/task_outcome` (`:303`), `_meta` keys `lousho.com/*`.
- Payloads are untyped `Record<string, unknown>`; no schema validation.

Gaps against section 3 that a migration would help with:
- `initialize` does not negotiate: always answers `protocolVersion: 1`, ignores `clientCapabilities`, sends no `agentInfo`.
- `session/new` ignores `cwd` and `mcpServers`.
- No `$/cancel_request`; no frame size, pending request or queue bounds.
- Reply correlation keys by `String(id)`, so numeric `1` and string `"1"` collide; an error reply to `session/request_permission` reads as a reject rather than a protocol error.
- `-32600` is used for "already running a prompt" (`:299`).
- `tool_call.kind` is always `other`; no `locations`.

Why not migrate immediately:
- 2.x has no drop-in connection class; moving to `agent()`/`AgentApp` rewrites `dispatch`, correlation and cancellation, which is most of the file. ADR-002 says not to rewrite before parity tests exist.
- Current tests (`src/acp/serveAcp.test.ts`, 4 tests) cover verification, questions, batched approvals and the blocked path, but not `initialize`, `session/cancel` or `session/update` payloads. There is nothing yet to prove parity against.
- Lousho extensions (`_lousho.com/*`, `_meta`) must survive the swap; check that the app API passes extension notifications and `_meta` through before committing to it.

Order:
1. Phase 0/1: add `@agentclientprotocol/sdk@2.7.0` exactly; use `import type` from the stable entrypoint and the `methods` constants inside `serveAcp.ts` (no runtime change). Add a schema-validation test that checks every frame `serveAcp` emits against `schema/v1/schema.json`.
2. Add parity tests on the existing PassThrough fixtures for each row in `protocol-matrix.json` marked `partial`.
3. Phase 3: put the SDK `agent()` app plus `ndJsonStream` behind the existing `serveAcp(agent, { input, write })` signature (the adapter), run both implementations against the same parity suite and the TCK, then delete the hand-rolled dispatch.
