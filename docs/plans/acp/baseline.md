# ACP Phase 0 regression baseline

Recorded 2026-12-02 on `feat/acp-master-plan` at `9a881451` (lousho `1.0.0-alpha.139`), working tree clean apart from untracked `docs/plans/`, `.playwright-mcp/`, `.serena/`.

## Environment

| Item | Value |
|---|---|
| Node | v25.2.1 (repo `engines.node >=22.19.0`) |
| TypeScript | 5.9.3 (`module: ESNext`, `moduleResolution: bundler`, `target: ES2022`) |
| Vitest | 1.6.1 |
| Build | tsup, `cjs` + `esm` |
| OS | macOS (darwin arm64) |

## Results

| Command | Result |
|---|---|
| `npx tsc --noEmit` | Pass (exit 0, no diagnostics) |
| `npm run lint` (`eslint src --max-warnings 0`) | Pass (exit 0, 0 warnings) |
| `npx vitest run src/acp src/cli src/coding src/session src/subagents` | Pass (exit 0): 13 files passed, 58 tests passed, 1 skipped, 0 failed, 1.81s |

Pre-existing failures: **none**. The one skipped test is `src/coding/runCodingTask.test.ts:35` (`test.skipIf(!nextFixture)`: the real Next.js fixture is absent). Node prints `ExperimentalWarning: SQLite is an experimental feature`; not a failure.

Test files run: `src/acp/serveAcp.test.ts` (4), `src/cli/{build,doctorSpec,init,studio,studioFreshness,unknownCommand}.test.ts`, `src/coding/{codingAgent,runCodingTask}.test.ts`, `src/session/{session,sessionFork,sessionStream,durableSession}.test.ts`. `src/subagents` exists but no test file matched under it.

ACP coverage today is 4 tests, all in `src/acp/serveAcp.test.ts`; `initialize`, `session/cancel` and `session/update` payloads are not asserted (see `protocol-matrix.json`).

Not run in this baseline: full `npm test`, `npm run build`.

## ACP TCK

**Status: blocked (not run).**

- Candidate pin: `agentclientprotocol/acp-tck` `v0.5.0` -> `7c71c4d1af0994e73bdc100c9f7f6b98f2319cda` (latest release at pin time). It targets v1 by default and judges against v1-unstable, which is a superset of v1-stable.
- Invocation it expects: `uvx --from git+https://github.com/agentclientprotocol/acp-tck@v0.5.0 acp-tck -- <agent command>`, launching a fresh stdio subprocess per test. `uv`/`uvx` and Python 3.14 are installed locally.
- Why blocked:
  1. The agent command would be `node bin/lousho.js acp <spec|agent-dir> [--model provider/model]`. Every session and prompt test drives real prompt turns, so it needs a real model provider and credentials, and spends tokens. There is no deterministic fake-model agent spec reachable from the CLI yet (the mock provider in `src/cli/acp.ts` is only injectable in-process by tests).
  2. Running it downloads and executes the TCK from GitHub at run time; that was not approved for this baseline run.
  3. `dist/` was last built 2026-12-01 and may not match HEAD; a run needs `npm run build` first.
- Unblock (Phase 0 task): add a CLI-reachable fixture agent backed by a deterministic fake model, build, then run the pinned TCK with `--agent-cwd` set to a scratch dir and record pass/fail/not applicable/not exercised per requirement. Expect `initialize`-negotiation, `$/cancel_request` and `session/load` rows to fail or skip given `protocol-matrix.json`.
