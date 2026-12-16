# Agent Client Protocol (ACP)

The [Agent Client Protocol](https://agentclientprotocol.com) lets an editor
drive a coding agent that runs as a subprocess: the editor writes JSON-RPC 2.0
requests to the agent's stdin, one JSON message per line, and reads the
agent's replies and streamed updates from its stdout. Zed and other editors
speak it. `lousho acp` serves any Lousho agent this way, so you can chat with
it, watch its tool calls and approve them from the editor's agent panel.

## The command

```bash
npx lousho acp agent.yaml                          # a spec file
npx lousho acp ./my-agent --model openai/gpt-4o    # an agent directory, on another model
npx lousho acp src/agent.ts                        # a .ts/.js module (createAgent() options or an agent)
```

```text
lousho acp <spec.yaml|spec.json|agent-dir|agent.ts> [--model provider/model]
```

`<path>` is loaded like [`lousho chat`](./cli.md#lousho-chat) loads it, and
`--model` works the same way. The `vendor/` model prefix chooses the provider;
with OpenRouter use `openrouter/<vendor>/<model>` (e.g.
`openrouter/openai/gpt-4o`). The editor starts the process; it runs until
stdin closes. stdout carries nothing but protocol messages: errors, and
anything the agent's code prints with `console.log`, go to stderr, which
editors show in their logs. A bad path or flag exits with code 1 and the coded
error (`LOUSHO_CONFIG_INVALID`, ...) on stderr.

## Zed

Add the agent to Zed's `settings.json`, then pick it in the agent panel:

```json
{
  "agent_servers": {
    "My Lousho agent": {
      "type": "custom",
      "command": "npx",
      "args": ["lousho", "acp", "/path/to/my-agent"],
      "env": { "OPENAI_API_KEY": "sk-..." }
    }
  }
}
```

Run it from the project that has `lousho` installed (or use
an absolute path to `node_modules/.bin/lousho` as `command`). Provider keys
come from `env` or from the environment Zed was started in.

## What is supported

Protocol version 1. The agent answers:

| Method | What it does |
| ------ | ------------ |
| `initialize` | Returns `protocolVersion: 1`, `agentInfo`, the prompt capabilities, `sessionCapabilities` and no auth methods. `loadSession` and the `list`, `resume` and `delete` session capabilities are advertised only when sessions are kept in a store with history (see [Keeping sessions](#keeping-sessions)); `close` always is. |
| `session/new` | Opens an SDK session (`agent.session()`): the prompts of one ACP session share their history. Returns `{ sessionId }` with the session's [modes](#session-modes) as `configOptions` and legacy `modes`. `cwd` and `mcpServers` are ignored; give the agent its MCP servers in its own config. |
| `session/prompt` | Runs one turn. Text blocks are the input; a `resource_link` block becomes a Markdown link to its URI. Resolves to `{ stopReason }` when the turn ends. |
| `session/cancel` (notification) | Aborts the session's running turn: its `session/prompt` resolves to `{ stopReason: 'cancelled' }`, and a permission request still open counts as rejected. |
| `session/close` | Cancels the session's running turn as `session/cancel` does, waits for it to end, releases the session's agent and MCP servers, and marks a kept session `closed`. An unknown or already closed session answers `-32002` with `data.sessionId`. |
| `session/load` | Kept sessions only. Reopens a session in the `cwd` it was opened in, sends its earlier user messages, agent messages, surfaced reasoning and finished tool calls as `session/update`s (each with its turn id in `_meta`), then answers with the session's `configOptions` and `modes`. Approvals, permission requests and system prompts are never replayed. |
| `session/resume` | Kept sessions only. Reopens a session like `session/load` without replaying anything. |
| `session/list` | Kept sessions only. Lists sessions newest first, 50 a page with `nextCursor`, optionally filtered by `cwd`: each with `sessionId`, `cwd`, `title` (the first line of its first prompt) and `updatedAt`. |
| `session/delete` | Kept sessions only. Removes a session that is not open on this connection, with its transcript and history. |
| `session/set_config_option` | Sets the `mode` option to one of the [session modes](#session-modes) it lists, and answers with every config option. Any other option, a boolean value or a mode it does not list answers `-32602`. |
| `session/set_mode` | The legacy way to switch the mode: `modeId` is one of the listed modes. Answers `{}`. |

While a turn runs the agent sends `session/update` notifications:

- `agent_message_chunk` with a `text` content block for each piece of text the model writes;
- `agent_thought_chunk` with a `text` content block for each piece of the model's [reasoning](./reasoning.md);
- `tool_call` (`status: 'in_progress'`, `kind: 'other'`, the tool's name as `title`, its arguments as `rawInput`) when a tool call starts;
- `tool_call_update` with `status: 'completed'` (the result as text content and as `rawOutput`) or `'failed'` (the error) when it ends.

Sub-agent runs started by the `task` tool are not forwarded; the `task` call
itself appears as one tool call.

**Permissions.** When a tool needs approval (`needsApproval`, `permissions`
rules that ask), the agent sends the editor a `session/request_permission`
request with the tool call and two options, `allow` (Allow, `allow_once`) and
`reject` (Reject, `reject_once`). The answer decides the approval with
`agent.approvals.streamResolve()` and the continued turn keeps streaming
updates; a rejection marks the tool call `failed` and the model carries on.
A turn may ask several times.

<a id="session-modes"></a>**Session modes.** The session's mode is its
[permission mode](./permission-modes.md). The client may pick the agent's own
mode (its `permissionMode`, `default` unless set) or any stricter one, never a
wider one, so an agent that runs in `default` offers `default`, `dontAsk` and
`plan`, and one that runs in `acceptEdits` also offers `acceptEdits`. A switch
applies from the session's next tool call, even in the middle of a turn. A
kept session records its mode and comes back in it, unless the agent's own
mode is stricter by then, in which case it comes back in the agent's mode.
Model selection is not offered yet.

**Questions.** An `ask_question` pause (`askQuestion: true`) is not mapped to
a permission request, because the user's answer can be free text. It ends the
turn (`end_turn`) with the question, and its numbered options, as the agent's
message; the next prompt of the session is the answer
(`agent.approvals.streamAnswer()`).

**Stop reasons.** `end_turn` for a normal finish, `max_turn_requests` when
`maxSteps` ran out, `max_tokens` when a `limits` budget tripped or the model
stopped on its output limit, `refusal` when a guardrail blocked or the
provider's content filter stopped the model, and `cancelled` after
`session/cancel`.

**Errors.** An unknown method answers JSON-RPC error `-32601`, a line that is
not JSON `-32700`, a line that is JSON but not a request object (`null`, an
array, a string, a number, or a non-string `method`) `-32600`, an unknown `sessionId` or an empty prompt `-32602`, and a
second prompt while one runs in the same session `-32600`. A run that fails
answers `-32603` with the error's message, and its SDK error code (for
example `LOUSHO_PROVIDER_RATE_LIMITED`) in `error.data.code`. A `null` or
non-object `params` reads as `{}`. A malformed line never stops the server.

## Not supported

- Model selection and config options other than the mode.
- Exclusive ownership of a kept session across connections or processes: two
  processes serving the same `--sessions` directory can open the same session.
- The editor's `fs/*` and `terminal/*` methods for a shared agent: only a
  factory-mode agent can use them (see [Editor files and terminals](#editor-files-and-terminals)).
- Image, audio and embedded-resource prompt blocks (text prompts only).
- `plan` updates, and `allow_always` /
  `reject_always` permission options.
- Authentication (`authMethods` is empty): provider keys come from the environment.

## Editor files and terminals

By default the agent reads files and runs commands with its own tools
([Workspace tools](./workspace-tools.md)). A factory-mode agent can send them
through the editor instead, from its session's `context.client`:

```ts
import * as readline from 'node:readline';
import { createAcpFsTools, createAcpTerminalTools, createAgent, NodeWorkspace, serveAcp } from 'lousho';

await serveAcp({
  factory: ({ workspace, client }) => createAgent({
    model: 'openai/gpt-4o-mini',
    tools: [
      ...createAcpFsTools(client, new NodeWorkspace({ root: workspace.cwd })),
      ...createAcpTerminalTools(client),
    ],
  }),
}, {
  input: readline.createInterface({ input: process.stdin }),
  write: (line) => process.stdout.write(`${line}\n`),
});
```

- `createAcpFsTools()` gives the usual file tools. When the editor advertised
  `fs.readTextFile` in `initialize`, `read_file` and `edit_file` read through
  `fs/read_text_file`, so they see unsaved changes; with `fs.writeTextFile`,
  writes go to `fs/write_text_file` and land in the editor's buffers. Listing,
  `stat`, `glob`, `grep`, deleting and making directories always use the
  local workspace, because ACP has no methods for them; `grep` therefore
  searches the files on disk, not unsaved buffers.
- `createAcpTerminalTools()` gives the `shell` tool, running each command as
  `/bin/sh -c <command>` in its own editor terminal (`terminal/create`, then
  `wait_for_exit`, `output` and `release`). A timeout, a cancelled turn or a
  closed session kills the terminal first. The output is stdout and stderr
  together, as the editor reports it, and the editor keeps at most 1,000,000
  bytes of it (`outputByteLimit`). It returns no tools when the editor did not
  advertise `terminal`, so a factory can always include it.
- Paths are sent as absolute paths inside the session's `cwd`; a path that
  leaves it is refused before anything is sent. A bridge only sends the `fs/*`
  and `terminal/*` methods the editor advertised, always under its own
  session id.

## Keeping sessions

By default a session lasts as long as the process. Start the server with
`lousho acp <path> --sessions <dir>` (or pass `serveAcp()` a `store` whose
`sessions` keep history, such as `fileStore(dir)` or a `SqliteStore`; a shared
agent's own `store` counts too) and each session records its metadata (`cwd`,
model, mode, title, `active` or `closed`) and its user-facing events next to its
transcript. The editor can then list, load, resume and delete sessions after
a restart. A session is loaded only in the `cwd` it was opened in, and a
session that has an owner (set by your own code through the SDK) is never
listed, loaded or deleted over ACP. Token deltas are not recorded; final
messages, reasoning, tool calls and plans are.

## In code

The protocol core is `serveAcp(agent, { input, write })`: it reads JSON-RPC
lines from any async iterable and hands each outgoing line to `write`, so you
can serve it over another transport or drive it in tests without a process.
It resolves once `input` ends, after aborting any running turn.

```ts
import * as readline from 'node:readline';
import { createAgent, serveAcp } from 'lousho';

const agent = createAgent({ model: 'openai/gpt-4o-mini', instructions: 'You are a coding assistant.' });

await serveAcp(agent, {
  input: readline.createInterface({ input: process.stdin }),
  write: (line) => process.stdout.write(`${line}\n`),
});
```

Pass `store` to keep the ACP sessions' transcripts in an `AgentStore` (for
example a `SqliteStore`); by default they use the agent's own `store`, or memory.

## Workspace verification

Use `lousho acp <agent> --verify <profile.json>` from the Git workspace root to
run host-approved checks after a normal prompt turn. The profile is a trusted
configuration file. Its commands execute in the workspace with literal
arguments and a limited environment.

```json
{
  "version": 1,
  "maxRepairs": 1,
  "checks": [
    { "id": "lint", "executable": "npm", "args": ["run", "lint"] },
    { "id": "build", "executable": "npm", "args": ["run", "build"], "timeoutMs": 120000 }
  ]
}
```

On a failed check, Lousho can pass the check output back to the same agent
session for a repair and then run the checks again. Verification compares
Git-visible workspace inputs before and after the checks, including dirty
and untracked files and excluding ignored outputs. The verification report
describes the configured checks for that snapshot. ACP's stop reason still
describes the prompt turn.

The initialize response exposes `_meta["lousho.com/verification"] = 1` when
configured. The opt-in `_lousho.com/verification` notification has a
`sessionId` and one of these types:

- `started` when verification begins.
- `check` with the attempt number, fingerprint and check evidence.
- `finished` with the final verification report.

A turn paused on a question also includes `_meta["lousho.com/question"]` with
the question ID, text and choices. The next prompt still carries the answer.
Connector sign-in requests expose `_meta["lousho.com/interaction"] = "sign-in"`
on the permission request. Clients can use these fields to distinguish an
input request from ordinary text or permission checks.

## Coding profile

An agent module can export `createCodingAgentConfig({ root, agent, verificationChecks })`
as its default export. The coding profile discovers files using workspace tools
and uses `propose_edit` and `apply_edit` for changes. The proposal carries the
workspace-relative path, exact removed and added text, and an opaque ID. Show the
proposal diff when asking for approval. The apply tool checks that the workspace
still matches the proposal and rejects stale changes.

Proposals are local to the running agent process. After restarting the
process, prepare and approve a new proposal. The first coding profile uses
one lead agent and protects npm manifests during verification. Lockfile
updates require a package-manager operation.

Verification preflight checks the workspace root, profile, and executable
availability before the model starts. For npm script checks, the CLI pins
the selected script and its pre/post hooks for the connection. Missing
prerequisites or changed commands block verification.

Each prompt emits `_lousho.com/task_outcome` with its own `runId` and
`sessionId`. The status can be verified, unverified, blocked, failed,
cancelled, or waiting-for-input. Verification notifications carry the
same `runId` so clients can associate the check report with the prompt.

For headless use, call `runCodingTask({ root, agent, task, verification, approve })`.
The same coding and ACP coordinator drives its approval and verification.
Omitting the approval callback rejects every proposed write. One call
completes one prompt. A task that needs input returns a waiting status.
