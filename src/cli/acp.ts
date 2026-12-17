/**
 * `lousho acp <path> [--model provider/model] [--verify <profile.json>]` - serve an agent over the
 * Agent Client Protocol on stdio, for editors such as Zed. The path
 * is what `lousho chat` takes. stdout carries only protocol messages, so
 * everything else (errors, the agent's own console output) goes to stderr.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gitWorkspaceFingerprint } from '../execution/gitWorkspaceFingerprint';
import { workspaceVerificationReadiness } from '../execution/workspaceVerificationReadiness';
import type { WorkspaceVerificationProfile } from '../execution/verifyWorkspace';
import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { serveAcp } from '../acp/serveAcp';
import type { AcpAgentFactory, AgentSessionContext } from '../acp/sessionContext';
import { createCodingAgentConfig } from '../coding/codingAgent';
import { createAgent, createAgentConfigOf, type CreateAgentConfig, type SimpleAgent } from '../createAgent';
import { fileStore } from '../storage/fileStore';
import { withConsoleOnStderr } from '../utils/consoleOnStderr';
import { exitCodeFor, parseCommand, stringValue, usageError, type CommandSpec } from './args';
import { buildAgent } from './chat';

const USAGE = 'Usage: lousho acp <spec.yaml|spec.json|agent-dir|agent.ts> [--model provider/model] [--verify <profile.json>] [--sessions <dir>] [--coding [--mcp-stdio] [--mcp-local-network]]';

const HELP = `${USAGE}

Serves an agent to an editor (Zed and other ACP clients) over the Agent Client Protocol on stdio.
Sessions share the agent and must open in its root; with --coding each session gets its own coding agent rooted at the absolute cwd the editor sends.
The path is a spec file (.yaml/.yml/.json), an agent directory, or a .ts/.js module exporting an agent or createAgent() options.
./.env is loaded when it exists (variables already set win).

Options:
  --model provider/model   use another model
  --verify profile.json    run check commands from this trusted profile after each completed turn
  --sessions dir           keep sessions in this directory, so the editor can list, load, resume and delete them
                           across restarts (without it they last as long as the process)
  --coding                 give each session the coding tools, rooted at its cwd (replaces the agent's own tools)
                           and the editor's HTTP MCP servers for that session (public endpoints only)
  --mcp-stdio              with --coding, also launch the editor's stdio MCP servers; they run without a sandbox
  --mcp-local-network      with --coding, also allow HTTP MCP servers on loopback, link-local or private addresses
  -h, --help               show this help`;

const SPEC: CommandSpec = { command: 'acp', usage: USAGE, positionals: 1, options: { model: { type: 'string' }, verify: { type: 'string' }, sessions: { type: 'string' }, coding: { type: 'boolean' }, 'mcp-stdio': { type: 'boolean' }, 'mcp-local-network': { type: 'boolean' } } };

/** Parses the arguments after `acp`; throws `LOUSHO_CONFIG_INVALID` for a missing path, an unknown flag or a flag without its value. */
export function parseAcpArgs(args: string[]): { path: string; model?: string; verify?: string; sessions?: string; coding?: boolean; mcpStdio?: boolean; mcpLocalNetwork?: boolean; help?: boolean } {
  const { values, positionals, help } = parseCommand(SPEC, args);
  if (help) return { path: '', help };
  if (positionals.length !== 1) throw usageError(SPEC, 'a path is required (a spec file, an agent directory or a .ts/.js agent module).');
  const mcpStdio = values['mcp-stdio'] === true;
  const mcpLocalNetwork = values['mcp-local-network'] === true;
  if ((mcpStdio || mcpLocalNetwork) && values.coding !== true) throw usageError(SPEC, '--mcp-stdio and --mcp-local-network need --coding.');
  return {
    path: positionals[0],
    model: stringValue(values.model),
    ...(values.verify !== undefined && { verify: stringValue(values.verify) }),
    ...(values.sessions !== undefined && { sessions: stringValue(values.sessions) }),
    ...(values.coding === true && { coding: true }),
    ...(mcpStdio && { mcpStdio }),
    ...(mcpLocalNetwork && { mcpLocalNetwork }),
  };
}

export interface AcpIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  /** `createAgent()` options that win over what the target says (tests pass a mock provider). */
  overrides?: CreateAgentConfig;
}

function sessionAgents(agent: SimpleAgent, parsed: ReturnType<typeof parseAcpArgs>, verificationChecks?: readonly string[]): SimpleAgent | AcpAgentFactory {
  if (parsed.coding !== true) return agent;
  const config = createAgentConfigOf(agent);
  if (!config) throw new Error('--coding needs an agent built by createAgent(); this target exposes no config.');
  return {
    factory: ({ workspace, mcpTools }) => {
      const coding = createCodingAgentConfig({ root: workspace.cwd, agent: config, verificationChecks });
      return createAgent(mcpTools ? { ...coding, tools: [...(coding.tools as unknown[]), mcpTools] } as CreateAgentConfig : coding);
    },
    mcp: {
      stdio: parsed.mcpStdio === true,
      localNetwork: parsed.mcpLocalNetwork === true,
      reservedNames: Object.keys(config.mcpServers ?? {}),
    },
  };
}

/** Runs `lousho acp` with the arguments after `acp` until stdin ends; resolves with the exit code. */
export async function runAcp(args: string[], io: AcpIo = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }): Promise<number> {
  try {
    const parsed = parseAcpArgs(args);
    if (parsed.help) {
      io.stdout.write(`${HELP}\n`);
      return 0;
    }
    const profile = parsed.verify === undefined ? undefined : JSON.parse(await readFile(parsed.verify, 'utf8')) as WorkspaceVerificationProfile;
    const verification = profile && (({ workspace: { cwd } }: AgentSessionContext) => ({
      cwd,
      profile,
      ensureReady: workspaceVerificationReadiness(cwd, profile),
      fingerprint: (signal?: AbortSignal) => gitWorkspaceFingerprint(cwd, signal),
    }));
    const agent = await buildAgent(parsed.path, io, parsed.model, 'acp');
    const source = sessionAgents(agent, parsed, profile?.checks.map(({ id }) => id));
    const input = readline.createInterface({ input: io.stdin, crlfDelay: Infinity });
    try {
      const store = parsed.sessions === undefined ? undefined : fileStore(resolve(parsed.sessions));
      await withConsoleOnStderr(() => serveAcp(source, { input, verification, ...(store && { store }), write: (line) => void io.stdout.write(`${line}\n`) }));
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
