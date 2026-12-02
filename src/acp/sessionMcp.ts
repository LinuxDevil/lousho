import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { noopLogger, type Logger } from '../execution/logger';
import { scrubSecrets } from '../execution/scrubSecrets';
import { commandEnv } from '../security/commandEnv';
import type { McpServerSpec } from '../spec/schema';
import { connectMcp } from '../tools/mcp/connect';
import type { NamedToolDescriptor } from '../types';
import { RpcError, type Json } from './rpcError';
import type { AgentSessionContext, OwnedResources, SessionMcpPolicy } from './sessionContext';

export type AcpMcpServer =
  | { kind: 'stdio'; name: string; command: string; args: string[]; env: Record<string, string> }
  | { kind: 'http'; name: string; url: string; headers: Record<string, string> };

export interface AuthorizedMcp {
  specs: Record<string, McpServerSpec>;
  secrets: string[];
}

const PREFIX = 'acp_';
const MAX_SERVERS = 16;
const MAX_NAME = 48;
const CONNECT_TIMEOUT_MS = 30_000;
const LOADER_ENV = /^(?:LD_|DYLD_)|^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PERL5OPT|PERL5LIB|RUBYOPT|BASH_ENV|ENV)$/i;
const STDIO_OPT_IN = 'stdio MCP servers listed by the client run without a sandbox, with this agent\'s authority, so they are off; '
  + 'the host can opt in with serveAcp({ factory, mcp: { stdio: true } }) or `lousho acp --coding --mcp-stdio`';

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const invalid = (message: string) => new RpcError(-32602, message);
const denied = (name: string, reason: string) => new RpcError(-32603, `MCP server '${name}' is not allowed: ${reason}.`, { code: 'LOUSHO_ACP_MCP_DENIED' });
const unsupported = (message: string) => new RpcError(-32603, message, { code: 'LOUSHO_ACP_MCP_UNSUPPORTED' });

function pairs(value: unknown, field: 'env' | 'headers', server: string): Record<string, string> {
  if (value === undefined) return {};
  if (!Array.isArray(value)) throw invalid(`MCP server '${server}': ${field} must be an array of { name, value } pairs.`);
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isObject(entry) || typeof entry.name !== 'string' || !/^[^\s=\0:]+$/.test(entry.name) || typeof entry.value !== 'string' || entry.value.includes('\0')) {
      throw invalid(`MCP server '${server}': every ${field} entry needs a string name and value.`);
    }
    const key = field === 'headers' ? entry.name.toLowerCase() : entry.name;
    if (seen.has(key)) throw invalid(`MCP server '${server}': ${field} lists '${entry.name}' twice.`);
    if (field === 'env' && LOADER_ENV.test(entry.name)) throw invalid(`MCP server '${server}': env cannot set '${entry.name}'.`);
    seen.add(key);
    out[entry.name] = entry.value;
  }
  return out;
}

function strings(value: unknown, server: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) throw invalid(`MCP server '${server}': args must be an array of strings.`);
  return value as string[];
}

function parseOne(entry: unknown): AcpMcpServer {
  if (!isObject(entry) || typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > MAX_NAME) {
    throw invalid(`Every session/new mcpServers entry needs a name of 1 to ${MAX_NAME} characters.`);
  }
  const { name, type } = entry;
  if (type === 'sse') throw unsupported(`MCP server '${name}': the SSE transport is not supported; use type 'http' or stdio.`);
  if (type === 'http') {
    if (typeof entry.url !== 'string') throw invalid(`MCP server '${name}': an http server needs a url.`);
    return { kind: 'http', name, url: entry.url, headers: pairs(entry.headers, 'headers', name) };
  }
  if ((type === undefined || type === 'stdio') && typeof entry.command === 'string' && entry.command) {
    return { kind: 'stdio', name, command: entry.command, args: strings(entry.args, name), env: pairs(entry.env, 'env', name) };
  }
  throw invalid(`MCP server '${name}': expected a stdio server ({ name, command, args, env }) or type 'http' ({ name, url, headers }).`);
}

/** Validates `session/new` mcpServers in ACP shape; refuses them all when the host has no session MCP policy. */
export function parseSessionMcpServers(raw: unknown, policy: SessionMcpPolicy | undefined): AcpMcpServer[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw invalid('session/new mcpServers must be an array.');
  if (raw.length === 0) return [];
  if (!policy) {
    throw unsupported('This ACP agent does not accept MCP servers from the client: configure them in the agent, or serve a factory with session MCP enabled (lousho acp --coding).');
  }
  if (raw.length > MAX_SERVERS) throw invalid(`session/new lists ${raw.length} MCP servers; at most ${MAX_SERVERS} are allowed.`);
  const servers = raw.map(parseOne);
  const reserved = new Set(policy.reservedNames ?? []);
  const seen = new Set<string>();
  for (const { name } of servers) {
    if (seen.has(name)) throw invalid(`session/new lists MCP server '${name}' twice.`);
    if (reserved.has(name)) throw invalid(`MCP server '${name}' conflicts with an MCP server the agent configures; rename it.`);
    seen.add(name);
  }
  return servers;
}

async function executableAt(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveExecutable(command: string, cwd: string, env: Record<string, string>): Promise<string | undefined> {
  if (command.includes('\0')) return undefined;
  if (isAbsolute(command) || /[\\/]/.test(command)) {
    const path = resolve(cwd, command);
    return (await executableAt(path)) ? path : undefined;
  }
  const extensions = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')] : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const extension of extensions) {
      const path = join(dir, command + extension);
      if (await executableAt(path)) return path;
    }
  }
  return undefined;
}

const fold = (path: string) => (process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path);

function inside(path: string, root: string): boolean {
  const rel = relative(fold(root), fold(path));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

async function untrustedLocation(path: string, roots: readonly string[]): Promise<string | undefined> {
  const real = await canonical(path);
  for (const root of [...roots, tmpdir()]) {
    const base = await canonical(root);
    if ([path, real].some((candidate) => inside(candidate, base) || inside(candidate, resolve(root)))) return `'${path}' is inside '${root}'`;
  }
  if (process.platform === 'win32') return undefined;
  for (const candidate of [real, dirname(real), path, dirname(path)]) {
    const info = await stat(candidate).catch(() => undefined);
    if (info && (info.mode & 0o002) !== 0) return `'${candidate}' is world-writable`;
  }
  return undefined;
}

function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const version = isIP(host);
  if (version === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 127 || a === 0 || (a === 169 && b === 254);
  }
  if (version !== 6) return false;
  if (host === '::1' || host === '::' || /^fe[89ab]/.test(host)) return true;
  const mapped = /^::ffff:(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/.exec(host);
  if (!mapped) return false;
  if (mapped[3]) return isLocalHost(mapped[3]);
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return isLocalHost(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
}

async function authorizeStdio(server: Extract<AcpMcpServer, { kind: 'stdio' }>, policy: SessionMcpPolicy, workspace: AgentSessionContext['workspace']): Promise<McpServerSpec> {
  if (policy.stdio !== true) throw denied(server.name, STDIO_OPT_IN);
  const env = commandEnv({ env: server.env });
  const host = commandEnv();
  const executable = await resolveExecutable(server.command, workspace.cwd, host);
  if (!executable) throw denied(server.name, `'${server.command}' is not an executable file on the host PATH`);
  const untrusted = policy.workspaceExecutables === true ? undefined : await untrustedLocation(executable, workspace.allowedRoots);
  if (untrusted) throw denied(server.name, `${untrusted}, which the session can write; the host can allow it with mcp.workspaceExecutables`);
  return { command: executable, args: server.args, env, cwd: workspace.cwd, stderr: 'capture', connectTimeoutMs: CONNECT_TIMEOUT_MS };
}

function authorizeHttp(server: Extract<AcpMcpServer, { kind: 'http' }>, policy: SessionMcpPolicy): McpServerSpec {
  let url: URL;
  try {
    url = new URL(server.url);
  } catch {
    throw invalid(`MCP server '${server.name}': url is not a valid URL.`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw denied(server.name, 'only http and https endpoints are allowed');
  if (policy.localNetwork !== true && isLocalHost(url.hostname)) {
    throw denied(server.name, 'it points at a loopback or link-local address; the host can allow it with mcp.localNetwork');
  }
  return { url: url.href, headers: server.headers, connectTimeoutMs: CONNECT_TIMEOUT_MS };
}

function secretsOf(server: AcpMcpServer): string[] {
  if (server.kind === 'stdio') return Object.values(server.env);
  const values = Object.values(server.headers);
  try {
    const url = new URL(server.url);
    values.push(decodeURIComponent(url.password), url.password, ...url.searchParams.values());
  } catch {
    return values;
  }
  return values;
}

/** Authorizes each server before anything starts: resolves stdio executables, filters env, checks HTTP destinations. */
export async function authorizeSessionMcp(servers: AcpMcpServer[], policy: SessionMcpPolicy, workspace: AgentSessionContext['workspace']): Promise<AuthorizedMcp> {
  const specs: Record<string, McpServerSpec> = {};
  for (const server of servers) {
    specs[`${PREFIX}${server.name}`] = server.kind === 'stdio' ? await authorizeStdio(server, policy, workspace) : authorizeHttp(server, policy);
  }
  return { specs, secrets: servers.flatMap(secretsOf) };
}

function redactor(secrets: readonly string[]): (text: string) => string {
  const values = [...new Set(secrets.filter((value) => value.length >= 4))].sort((a, b) => b.length - a.length);
  return (text) => scrubSecrets(values.reduce((out, value) => out.split(value).join('[redacted]'), text));
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Connects one ACP session's MCP servers; the connections belong to the session's resources and close with it. */
export class SessionMcpManager {
  constructor(
    private readonly resources: OwnedResources,
    private readonly signal: AbortSignal
  ) {}

  async connect({ specs, secrets }: AuthorizedMcp): Promise<Record<string, NamedToolDescriptor>> {
    this.signal.throwIfAborted();
    const redact = redactor(secrets);
    const logger: Logger = { ...noopLogger, warn: (message) => console.warn(`[lousho] ${redact(message)}`) };
    const pending = connectMcp(specs, { lazy: false, onError: 'throw', logger, signal: this.signal });
    this.resources.add(async () => (await pending.catch(() => undefined))?.close());
    try {
      return (await untilAborted(pending, this.signal)).tools;
    } catch (error) {
      if (this.signal.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const code = (error as { code?: unknown }).code;
      throw new RpcError(-32603, redact(message), { code: typeof code === 'string' ? code : 'LOUSHO_MCP_START_FAILED' });
    }
  }
}
