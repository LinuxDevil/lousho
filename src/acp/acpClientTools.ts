/**
 * Tools that work through the ACP client (the editor) instead of this process: file reads and writes go to the
 * editor's `fs/*` methods, so the agent sees and edits unsaved buffers, and shell commands run in the editor's
 * `terminal/*`. Opt-in: a factory-mode agent builds them from its session's `client` bridge.
 */
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { DefinedTool } from '../tools/defineTool';
import { createFsTools, type FsToolsOptions } from '../tools/workspace/fsTools';
import { createShellTool, type ShellToolOptions } from '../tools/workspace/shellTool';
import type { FsProvider, ShellExecOptions, ShellExecResult, ShellProvider } from '../tools/workspace/types';

/** What the client said it can do in `initialize` (`clientCapabilities`). */
export interface AcpClientCapabilities {
  /** `fs/read_text_file`: the editor reads files, unsaved changes included. */
  readTextFile: boolean;
  /** `fs/write_text_file`: the editor writes files. */
  writeTextFile: boolean;
  /** `terminal/*`: the editor runs commands. */
  terminal: boolean;
}

/** The ACP client, seen from one session: requests carry the session's id and stop with the session. */
export interface AcpClientBridge {
  /** The ACP session id. */
  readonly sessionId: string;
  /** The session's absolute working directory. */
  readonly cwd: string;
  /** What the client advertised. A request the client did not advertise is refused before it is sent. */
  readonly capabilities: AcpClientCapabilities;
  /** Aborted when the session ends. */
  readonly lifetimeSignal: AbortSignal;
  /**
   * Sends one `fs/*` or `terminal/*` request (without `sessionId`, which the bridge adds) and resolves to its
   * result. Rejects with the client's error, when `signal` aborts, or when the connection has closed.
   */
  request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

/** The absolute path of a workspace-relative path, refusing one that leaves the session's directory. */
function absoluteIn(cwd: string, path: string): string {
  const absolute = resolve(cwd, path);
  const inside = relative(cwd, absolute);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`Path is outside the workspace: ${path}`);
  return absolute;
}

/**
 * A file system whose reads and writes go to the editor where it advertised them, and everything else (listing,
 * stat, mkdir, rm, glob, links) to `local`, which must be the same directory as the session's `cwd`.
 */
export function acpFsProvider(bridge: AcpClientBridge, local: FsProvider): FsProvider {
  const { readTextFile, writeTextFile } = bridge.capabilities;
  // `local` may be a class instance (NodeWorkspace), so its methods are bound rather than spread.
  const optional = (['glob', 'getMode', 'chmod', 'realPath', 'readFileBytes'] as const).flatMap((name) => {
    // Bytes from disk would miss the editor's unsaved changes, so edit_file must read text through the editor too.
    if (name === 'readFileBytes' && readTextFile) return [];
    const method = local[name];
    return typeof method === 'function' ? [[name, method.bind(local)]] : [];
  });
  const provider: FsProvider = {
    ...(Object.fromEntries(optional) as Partial<FsProvider>),
    stat: (path) => local.stat(path),
    readdir: (path) => local.readdir(path),
    mkdir: (path) => local.mkdir(path),
    rm: (path, options) => local.rm(path, options),
    readFile: !readTextFile ? (path) => local.readFile(path) : async (path) => {
      const result = await bridge.request('fs/read_text_file', { path: absoluteIn(bridge.cwd, path) });
      if (typeof result.content !== 'string') throw new Error(`The editor did not return the content of ${path}.`);
      return result.content;
    },
    writeFile: !writeTextFile ? (path, content) => local.writeFile(path, content) : async (path, content) => {
      const absolute = absoluteIn(bridge.cwd, path);
      // writeFile creates missing parents; the editor may not.
      const parent = relative(bridge.cwd, dirname(absolute)).split(sep).join('/');
      if (parent !== '') await local.mkdir(parent);
      await bridge.request('fs/write_text_file', { path: absolute, content });
    },
  };
  return provider;
}

/** Options of {@link acpShellProvider}. */
export interface AcpShellOptions {
  /** The program and leading arguments a command line runs under. Default `['/bin/sh', '-c']`. */
  shell?: readonly [string, ...string[]];
  /** Most bytes of output the editor keeps per command (`outputByteLimit`). Default 1,000,000. */
  outputByteLimit?: number;
}

const ignore = () => undefined;

/** Resolves when `signal` aborts. */
const aborted = (signal: AbortSignal) => new Promise<void>((resolve) => {
  if (signal.aborted) return resolve();
  signal.addEventListener('abort', () => resolve(), { once: true });
});

/**
 * Runs commands in the editor's terminals (`terminal/create`, `wait_for_exit`, `output`, `kill`, `release`). Each
 * command gets its own terminal, released once its output is read. A timeout, an abort or the end of the session
 * kills it. The output is stdout and stderr together, as the editor reports it.
 */
export function acpShellProvider(bridge: AcpClientBridge, options: AcpShellOptions = {}): ShellProvider {
  if (!bridge.capabilities.terminal) throw new Error('The ACP client did not advertise terminal support.');
  const [program, ...leading] = options.shell ?? ['/bin/sh', '-c'];
  const outputByteLimit = options.outputByteLimit ?? 1_000_000;
  return {
    shell: program,
    async exec(command: string, exec: ShellExecOptions = {}): Promise<ShellExecResult> {
      const timeout = new AbortController();
      const stop = { signal: AbortSignal.any([timeout.signal, bridge.lifetimeSignal, ...(exec.signal ? [exec.signal] : [])]) };
      if (stop.signal.aborted) return { stdout: '', stderr: '', exitCode: null, timedOut: false, aborted: true };
      const created = await bridge.request('terminal/create', {
        command: program,
        args: [...leading, command],
        cwd: absoluteIn(bridge.cwd, exec.cwd ?? '.'),
        env: Object.entries(exec.env ?? {}).map(([name, value]) => ({ name, value })),
        outputByteLimit,
      });
      const terminalId = created.terminalId;
      if (typeof terminalId !== 'string' || terminalId === '') throw new Error('The editor did not return a terminal id.');
      const ids = { terminalId };
      let timedOut = false;
      const timer = exec.timeoutMs === undefined ? undefined : setTimeout(() => {
        timedOut = true;
        timeout.abort();
      }, exec.timeoutMs);
      try {
        const exit = await Promise.race([
          bridge.request('terminal/wait_for_exit', ids, stop.signal).catch((error: unknown) => {
            if (stop.signal.aborted) return undefined;
            throw error;
          }),
          aborted(stop.signal).then(() => undefined),
        ]);
        if (!exit) await bridge.request('terminal/kill', ids).catch(ignore);
        const output = await bridge.request('terminal/output', ids).catch(() => ({ output: '', truncated: false }));
        const text = typeof output.output === 'string' ? output.output : '';
        const exitCode = exit && typeof exit.exitCode === 'number' ? exit.exitCode : null;
        return {
          stdout: output.truncated === true ? `[The editor kept only the end of the output.]\n${text}` : text,
          stderr: '',
          exitCode,
          timedOut,
          ...(!exit && !timedOut && { aborted: true }),
        };
      } finally {
        if (timer) clearTimeout(timer);
        await bridge.request('terminal/release', ids).catch(ignore);
      }
    },
  };
}

/**
 * The file system tools (`createFsTools`) over {@link acpFsProvider}: `read_file` and `edit_file` see the editor's
 * unsaved changes and writes land in its buffers where the client advertised `fs`; the rest runs on `local`.
 */
export function createAcpFsTools(bridge: AcpClientBridge, local: FsProvider, options?: FsToolsOptions): DefinedTool[] {
  return createFsTools(acpFsProvider(bridge, local), options);
}

/**
 * The `shell` tool (`createShellTool`) over {@link acpShellProvider}, so commands run in the editor's terminals. Empty
 * when the client did not advertise terminal support, so a factory can always spread it into its tools.
 */
export function createAcpTerminalTools(bridge: AcpClientBridge, options?: ShellToolOptions & AcpShellOptions): DefinedTool[] {
  if (!bridge.capabilities.terminal) return [];
  return [createShellTool(acpShellProvider(bridge, options), options)];
}
