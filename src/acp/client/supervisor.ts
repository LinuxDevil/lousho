import { spawn, type ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { scrubSecrets } from '../../execution/scrubSecrets';
import { commandEnv, refusedEnvName } from '../../security/commandEnv';
import { AcpClientError } from './errors';

/** A trusted external ACP agent: how to spawn it and its deadlines. */
export type AcpAgentDefinition = {
  /** Stable id used in errors and local session ids. */
  id: string;
  /** Executable, spawned without a shell. */
  command: string;
  /** Arguments passed as-is. */
  args: string[];
  /** Extra environment; only `PATH` and `HOME` come from the host. */
  env?: Record<string, string>;
  /** Working directory of the agent process. */
  cwd?: string;
  /** Deadline for spawn plus `initialize`. */
  startupTimeoutMs: number;
  /** Deadline for each non-prompt request. */
  requestTimeoutMs: number;
  /** Grace period on close before the process group is killed. */
  shutdownTimeoutMs: number;
  /** Optional deadline for one prompt turn; on expiry it rejects with `turn_timeout`, sends `session/cancel` and stops the agent if the turn has not ended `shutdownTimeoutMs` later. */
  turnTimeoutMs?: number;
};

type Host = { env: Readonly<Record<string, string | undefined>>; platform: string };

const HOST_ENV = ['PATH', 'HOME'];
const WINDOWS_HOST_ENV = ['USERPROFILE', 'SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'WINDIR'];

function invalid(message: string, agentId?: string): AcpClientError {
  return new AcpClientError('invalid_definition', message, { agentId });
}

function isDeadline(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export function validateDefinition(definition: AcpAgentDefinition): void {
  const id = typeof definition.id === 'string' ? definition.id : undefined;
  if (!id) throw invalid('ACP agent definition needs a non-empty id.');
  if (typeof definition.command !== 'string' || !definition.command) throw invalid(`ACP agent '${id}': command must be a non-empty string.`, id);
  if (!Array.isArray(definition.args) || definition.args.some((arg) => typeof arg !== 'string')) throw invalid(`ACP agent '${id}': args must be strings.`, id);
  for (const key of ['startupTimeoutMs', 'requestTimeoutMs', 'shutdownTimeoutMs'] as const) {
    if (!isDeadline(definition[key])) throw invalid(`ACP agent '${id}': ${key} must be a positive finite number.`, id);
  }
  if (definition.turnTimeoutMs !== undefined && !isDeadline(definition.turnTimeoutMs)) throw invalid(`ACP agent '${id}': turnTimeoutMs must be a positive finite number.`, id);
  if (definition.cwd !== undefined && typeof definition.cwd !== 'string') throw invalid(`ACP agent '${id}': cwd must be a string.`, id);
  for (const [key, value] of Object.entries(definition.env ?? {})) {
    if (typeof value !== 'string') throw invalid(`ACP agent '${id}': env '${key}' must be a string.`, id);
  }
  agentEnv(definition.env);
}

export function agentEnv(env: Readonly<Record<string, string>> | undefined, host: Host = { env: process.env, platform: process.platform }): Record<string, string> {
  for (const key of Object.keys(env ?? {})) {
    if (refusedEnvName(key)) throw invalid(`ACP agent env cannot set '${JSON.stringify(key).slice(1, -1)}'.`);
  }
  const names = host.platform === 'win32' ? [...HOST_ENV, ...WINDOWS_HOST_ENV] : HOST_ENV;
  return commandEnv({ env: env ? { ...env } : undefined, inheritEnv: names }, { base: false, host });
}

const MIN_SECRET_VALUE = 8;
const TRUNCATED = '[truncated]';
const PREFIX_WORDS = 2;

export function secretRedactor(env: Readonly<Record<string, string>> | undefined): (text: string) => string {
  const values = [...new Set(Object.values(env ?? {}).filter((value) => value.length >= MIN_SECRET_VALUE))].sort((a, b) => b.length - a.length);
  return (text) => scrubSecrets(values.reduce((out, value) => out.split(value).join('[redacted]'), text));
}

function isSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n' || char === '\f' || char === '\v';
}

function runStart(text: string, end: number): number {
  let index = end;
  while (index > 0 && !isSpace(text[index - 1]!)) index -= 1;
  return index;
}

function spaceStart(text: string, end: number): number {
  let index = end;
  while (index > 0 && isSpace(text[index - 1]!)) index -= 1;
  return index;
}

export class StderrCapture {
  private readonly lines: string[] = [];
  private partial = '';
  private size = 0;
  private skipping = false;

  constructor(
    private readonly maxChars: number,
    private readonly onLine?: (line: string) => void,
    private readonly redact: (text: string) => string = scrubSecrets
  ) {}

  push(chunk: string): void {
    let data = chunk;
    if (this.skipping) {
      const end = data.search(/\s/);
      if (end < 0) return;
      this.skipping = false;
      data = data.slice(end);
    }
    this.partial += data;
    const parts = this.partial.split('\n');
    this.partial = parts.pop() ?? '';
    for (const line of parts) this.add(this.redact(line));
    if (this.partial.length > this.maxChars) this.overflow();
  }

  text(): string {
    const all = [...this.lines, ...(this.partial ? [this.redact(this.partial)] : [])].join('\n');
    return all.length > this.maxChars ? all.slice(-this.maxChars) : all;
  }

  private overflow(): void {
    const keep = Math.floor(this.maxChars / 2);
    const { partial } = this;
    const last = runStart(partial, partial.length);
    if (partial.length - last > keep) {
      const head = `${this.redact(partial.slice(0, last))}${TRUNCATED}`;
      this.skipping = true;
      this.partial = '';
      this.add(head);
      return;
    }
    let cut = last;
    for (let word = 0; word < PREFIX_WORDS && cut > 0; word += 1) {
      const before = runStart(partial, spaceStart(partial, cut));
      if (partial.length - before > keep) break;
      cut = before;
    }
    const tail = partial.slice(cut);
    const whole = this.redact(partial);
    if (!whole.endsWith(tail)) {
      this.skipping = true;
      this.partial = '';
      this.add(`${whole}${TRUNCATED}`);
      return;
    }
    this.partial = tail;
    this.add(this.redact(partial.slice(0, cut)));
  }

  private add(line: string): void {
    try {
      this.onLine?.(line);
    } catch {
      void 0;
    }
    const kept = line.length > this.maxChars ? line.slice(-this.maxChars) : line;
    this.lines.push(kept);
    this.size += kept.length + 1;
    while (this.size > this.maxChars && this.lines.length > 1) this.size -= this.lines.shift()!.length + 1;
  }
}

export type ExitStatus = { code: number | null; signal: string | null };

export type AgentProcess = {
  pid: number | undefined;
  input: ReadableStream<Uint8Array>;
  output: WritableStream<Uint8Array>;
  stderr: StderrCapture;
  exited: Promise<ExitStatus>;
  exitStatus(): ExitStatus | undefined;
  endInput(): void;
  kill(signal: NodeJS.Signals): void;
};

const STDERR_DRAIN_MS = 200;
const live = new Set<AgentProcess>();
let exitHookInstalled = false;

function killAllOnExit(): void {
  for (const agent of live) agent.kill('SIGKILL');
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      void 0;
    }
  }
  try {
    child.kill(signal);
  } catch {
    void 0;
  }
}

export async function spawnAgent(
  definition: AcpAgentDefinition,
  options: { maxStderrChars: number; onStderr?: (line: string) => void }
): Promise<AgentProcess> {
  const env = agentEnv(definition.env);
  const child = spawn(definition.command, definition.args, {
    cwd: definition.cwd,
    env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  const stderr = new StderrCapture(options.maxStderrChars, options.onStderr, secretRedactor(definition.env));
  let status: ExitStatus | undefined;
  const stderrEnded = new Promise<void>((resolve) => {
    child.stderr!.once('close', resolve);
    child.stderr!.once('end', resolve);
  });
  const exited = new Promise<ExitStatus>((resolve) => {
    child.once('exit', (code, signal) => {
      const exit = { code, signal };
      void Promise.race([stderrEnded, new Promise((settle) => setTimeout(settle, STDERR_DRAIN_MS))]).then(() => {
        status = exit;
        resolve(exit);
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error) =>
      reject(new AcpClientError('spawn_failed', `ACP agent '${definition.id}' could not be started: ${error.message}`, { agentId: definition.id, cause: error }))
    );
  });
  child.on('error', () => undefined);
  child.stdin!.on('error', () => undefined);
  child.stdout!.on('error', () => undefined);
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => stderr.push(chunk));
  const agent: AgentProcess = {
    pid: child.pid,
    input: Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>,
    output: Writable.toWeb(child.stdin!) as unknown as WritableStream<Uint8Array>,
    stderr,
    exited,
    exitStatus: () => status,
    endInput: () => {
      if (!child.stdin!.destroyed) child.stdin!.end();
    },
    kill: (signal) => killGroup(child, signal),
  };
  live.add(agent);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', killAllOnExit);
  }
  void exited.then(() => live.delete(agent));
  return agent;
}
