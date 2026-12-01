/**
 * `lousho acp <path> [--model provider/model] [--verify <profile.json>]` - serve an agent over the
 * Agent Client Protocol on stdio, for editors such as Zed. The path
 * is what `lousho chat` takes. stdout carries only protocol messages, so
 * everything else (errors, the agent's own console output) goes to stderr.
 */
import { readFile } from 'node:fs/promises';
import { gitWorkspaceFingerprint } from '../execution/gitWorkspaceFingerprint';
import { workspaceVerificationReadiness } from '../execution/workspaceVerificationReadiness';
import type { WorkspaceVerificationProfile } from '../execution/verifyWorkspace';
import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { serveAcp } from '../acp/serveAcp';
import type { CreateAgentConfig } from '../createAgent';
import { withConsoleOnStderr } from '../utils/consoleOnStderr';
import { exitCodeFor, parseCommand, stringValue, usageError, type CommandSpec } from './args';
import { buildAgent } from './chat';

const USAGE = 'Usage: lousho acp <spec.yaml|spec.json|agent-dir|agent.ts> [--model provider/model] [--verify <profile.json>]';

const HELP = `${USAGE}

Serves an agent to an editor (Zed and other ACP clients) over the Agent Client Protocol on stdio.
The path is a spec file (.yaml/.yml/.json), an agent directory, or a .ts/.js module exporting an agent or createAgent() options.
./.env is loaded when it exists (variables already set win).

Options:
  --model provider/model   use another model
  --verify profile.json    run check commands from this trusted profile after each completed turn
  -h, --help               show this help`;

const SPEC: CommandSpec = { command: 'acp', usage: USAGE, positionals: 1, options: { model: { type: 'string' }, verify: { type: 'string' } } };

/** Parses the arguments after `acp`; throws `LOUSHO_CONFIG_INVALID` for a missing path, an unknown flag or a flag without its value. */
export function parseAcpArgs(args: string[]): { path: string; model?: string; verify?: string; help?: boolean } {
  const { values, positionals, help } = parseCommand(SPEC, args);
  if (help) return { path: '', help };
  if (positionals.length !== 1) throw usageError(SPEC, 'a path is required (a spec file, an agent directory or a .ts/.js agent module).');
  return { path: positionals[0], model: stringValue(values.model), ...(values.verify !== undefined && { verify: stringValue(values.verify) }) };
}

export interface AcpIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** `createAgent()` options that win over what the target says (tests pass a mock provider). */
  overrides?: CreateAgentConfig;
}

/** Runs `lousho acp` with the arguments after `acp` until stdin ends; resolves with the exit code. */
export async function runAcp(args: string[], io: AcpIo = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }): Promise<number> {
  try {
    const parsed = parseAcpArgs(args);
    if (parsed.help) {
      io.stdout.write(`${HELP}\n`);
      return 0;
    }
    const cwd = process.cwd();
    const profile = parsed.verify === undefined ? undefined : JSON.parse(await readFile(parsed.verify, 'utf8')) as WorkspaceVerificationProfile;
    const verification = profile === undefined ? undefined : {
      cwd,
      profile,
      ensureReady: workspaceVerificationReadiness(cwd, profile),
      fingerprint: (signal?: AbortSignal) => gitWorkspaceFingerprint(cwd, signal),
    };
    const agent = await buildAgent(parsed.path, io, parsed.model, 'acp');
    const input = readline.createInterface({ input: io.stdin, crlfDelay: Infinity });
    try {
      await withConsoleOnStderr(() => serveAcp(agent, { input, verification, write: (line) => void io.stdout.write(`${line}\n`) }));
    } finally {
      input.close();
      await agent.close().catch(() => undefined);
    }
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return exitCodeFor(error);
  }
}
