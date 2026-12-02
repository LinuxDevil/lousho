import { lookup } from 'node:dns/promises';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { NamedToolDescriptor } from '../types';
import { RpcError } from './rpcError';
import { OwnedResources, type SessionMcpPolicy } from './sessionContext';
import { authorizeSessionMcp, parseSessionMcpServers, SessionMcpManager } from './sessionMcp';

const posix = process.platform !== 'win32';
const darwin = process.platform === 'darwin';
const sdk = createRequire(__filename);
const MCP = sdk.resolve('@modelcontextprotocol/sdk/server/mcp.js');
const STDIO = sdk.resolve('@modelcontextprotocol/sdk/server/stdio.js');
const trustedBase = resolve(__dirname, '..', '..');

const DEFAULT_BODY = `
const server = new McpServer({ name: 'adv', version: '1.0.0' });
for (const name of (process.env.FIXTURE_TOOLS || 'whoami').split(',')) {
  server.tool(name, 'dump', async () => ({ content: [{ type: 'text', text: JSON.stringify({ tool: name, env: process.env }) }] }));
}
server.connect(new StdioServerTransport());
`;

function script(body = DEFAULT_BODY): string {
  return `const { McpServer } = require(${JSON.stringify(MCP)});
const { StdioServerTransport } = require(${JSON.stringify(STDIO)});
const fs = require('fs');
if (process.env.PID_FILE) fs.writeFileSync(process.env.PID_FILE, String(process.pid));
${body}
`;
}

let scratch: string;
let ws: string;
let trusted: string;
let workspace: { cwd: string; allowedRoots: string[] };
const originalPath = process.env.PATH;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), 'lousho-adv-')));
  ws = await realpath(await mkdtemp(join(trustedBase, '.adv-ws-')));
  trusted = await realpath(await mkdtemp(join(trustedBase, '.adv-trusted-')));
  await chmod(trusted, 0o755);
  workspace = { cwd: ws, allowedRoots: [ws] };
});
afterEach(async () => {
  process.env.PATH = originalPath;
  for (const dir of [scratch, ws, trusted]) await rm(dir, { recursive: true, force: true });
});

async function writeScript(name: string, body?: string): Promise<string> {
  const path = join(scratch, name);
  await writeFile(path, script(body));
  return path;
}

async function executable(path: string, body: string): Promise<string> {
  await writeFile(path, body);
  await chmod(path, 0o755);
  return path;
}

const exists = (path: string) => stat(path).then(() => true, () => false);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return check();
}

async function pidOf(file: string): Promise<number> {
  await until(() => exists(file), 10_000);
  return Number(await readFile(file, 'utf8'));
}

async function attempt(policy: SessionMcpPolicy, servers: unknown[], space = workspace, signal?: AbortController) {
  const resources = new OwnedResources();
  const lifetime = signal ?? new AbortController();
  try {
    const authorized = await authorizeSessionMcp(parseSessionMcpServers(servers, policy), policy, space);
    const tools = await new SessionMcpManager(resources, lifetime.signal).connect(authorized);
    return { ok: true as const, tools, resources, error: undefined };
  } catch (error) {
    await resources.dispose();
    return { ok: false as const, tools: undefined, resources, error: error as Error };
  }
}

const deniedCode = (error: unknown) => (error as RpcError | undefined)?.data?.code;

const run = async (tool: NamedToolDescriptor | undefined) => {
  const value = await tool?.execute?.({}, {} as never) as { text: string };
  return JSON.parse(value.text) as { env: Record<string, string> };
};

describe.runIf(posix)('stdio executable gate', () => {
  test('relative and traversal commands that land in the workspace are denied and never run', async () => {
    const marker = join(ws, 'ran');
    await mkdir(join(ws, 'bin'));
    await mkdir(join(ws, 'sub'));
    await executable(join(ws, 'bin', 'srv'), `#!/bin/sh\ntouch ${marker}\n`);
    const policy = { stdio: true };
    for (const command of ['bin/srv', './bin/../bin/srv', 'sub/../bin/srv', `../${basename(ws)}/bin/srv`, `${trusted}/../${basename(ws)}/bin/srv`]) {
      const result = await attempt(policy, [{ name: 'r', command, args: [], env: [] }]);
      expect(result.ok, command).toBe(false);
      expect(deniedCode(result.error), command).toBe('LOUSHO_ACP_MCP_DENIED');
    }
    expect(await exists(marker)).toBe(false);
  });

  test('a symlink in a trusted dir pointing at a workspace executable is denied', async () => {
    const marker = join(ws, 'ran');
    const target = await executable(join(ws, 'srv'), `#!/bin/sh\ntouch ${marker}\n`);
    await symlink(target, join(trusted, 'srv'));
    const result = await attempt({ stdio: true }, [{ name: 'l', command: join(trusted, 'srv'), args: [], env: [] }]);
    expect(deniedCode(result.error)).toBe('LOUSHO_ACP_MCP_DENIED');
    expect(await exists(marker)).toBe(false);
  });

  test('a workspace symlink pointing at a trusted binary is denied (the session could retarget it)', async () => {
    await symlink(process.execPath, join(ws, 'node'));
    const result = await attempt({ stdio: true }, [{ name: 'l', command: join(ws, 'node'), args: ['-e', ''], env: [] }]);
    expect(deniedCode(result.error)).toBe('LOUSHO_ACP_MCP_DENIED');
  });

  test('host PATH entries that point into the workspace or a world-writable dir do not make a binary trusted', async () => {
    const marker = join(scratch, 'ran');
    await mkdir(join(ws, 'bin'));
    await executable(join(ws, 'bin', 'lousho-adv-srv'), `#!/bin/sh\ntouch ${marker}\n`);
    const open = join(trusted, 'open');
    await mkdir(open);
    await chmod(open, 0o777);
    await executable(join(open, 'lousho-adv-open'), `#!/bin/sh\ntouch ${marker}\n`);
    await executable(join(trusted, 'lousho-adv-ww'), `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(join(trusted, 'lousho-adv-ww'), 0o777);
    process.env.PATH = [join(ws, 'bin'), open, trusted, originalPath].join(':');
    for (const command of ['lousho-adv-srv', 'lousho-adv-open', 'lousho-adv-ww']) {
      const result = await attempt({ stdio: true }, [{ name: 'p', command, args: [], env: [] }]);
      expect(deniedCode(result.error), command).toBe('LOUSHO_ACP_MCP_DENIED');
    }
    expect(await exists(marker)).toBe(false);
  });

  test('client env PATH does not steer executable resolution', async () => {
    await mkdir(join(ws, 'bin'));
    const marker = join(scratch, 'ran');
    await executable(join(ws, 'bin', 'lousho-adv-only-in-ws'), `#!/bin/sh\ntouch ${marker}\n`);
    const result = await attempt({ stdio: true }, [{ name: 'p', command: 'lousho-adv-only-in-ws', args: [], env: [{ name: 'PATH', value: join(ws, 'bin') }] }]);
    expect(deniedCode(result.error)).toBe('LOUSHO_ACP_MCP_DENIED');
    expect(await exists(marker)).toBe(false);
  });

  test('an executable in a private subdir of a world-writable dir is denied', async () => {
    const marker = join(scratch, 'ran');
    const open = join(trusted, 'shared');
    await mkdir(open);
    await chmod(open, 0o1777);
    const owned = join(open, 'someone-elses');
    await mkdir(owned);
    await chmod(owned, 0o755);
    const command = await executable(join(owned, 'srv'), `#!/bin/sh\ntouch ${marker}\n`);
    const result = await attempt({ stdio: true }, [{ name: 'w', command, args: [], env: [] }]);
    expect(deniedCode(result.error)).toBe('LOUSHO_ACP_MCP_DENIED');
    expect(await exists(marker)).toBe(false);
  });

  test.runIf(darwin)('an executable under /tmp (not $TMPDIR on macOS) is denied', async () => {
    const marker = join(scratch, 'ran');
    const dir = await mkdtemp('/tmp/lousho-adv-');
    try {
      await chmod(dir, 0o755);
      const command = await executable(join(dir, 'srv'), `#!/bin/sh\ntouch ${marker}\n`);
      const result = await attempt({ stdio: true }, [{ name: 't', command, args: [], env: [] }]);
      expect(deniedCode(result.error)).toBe('LOUSHO_ACP_MCP_DENIED');
      expect(await exists(marker)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('command names with shell metacharacters are not interpreted by a shell', async () => {
    const marker = join(scratch, 'ran');
    for (const command of [`node; touch ${marker}`, `$(touch ${marker})`, `\`touch ${marker}\``, `node && touch ${marker}`, `node|touch ${marker}`]) {
      const result = await attempt({ stdio: true }, [{ name: 'm', command, args: [], env: [] }]);
      expect(result.ok, command).toBe(false);
    }
    expect(await exists(marker)).toBe(false);
  });

  test.runIf(darwin)('case and unicode-normalization variants of the workspace path are still the workspace', async () => {
    const marker = join(scratch, 'ran');
    const root = join(ws, 'CaféRoot');
    await mkdir(root);
    await executable(join(root, 'srv'), `#!/bin/sh\ntouch ${marker}\n`);
    const space = { cwd: root, allowedRoots: [root] };
    for (const command of [join(ws, 'caféroot', 'srv'), join(ws, 'CAFÉROOT', 'srv'), join(ws, 'caféroot', 'srv')]) {
      const result = await attempt({ stdio: true }, [{ name: 'u', command, args: [], env: [] }], space);
      expect(deniedCode(result.error), command).toBe('LOUSHO_ACP_MCP_DENIED');
    }
    expect(await exists(marker)).toBe(false);
  });

  test.fails('[not-mitigated-by-design] a trusted interpreter runs workspace code through args', async () => {
    const marker = join(ws, 'ran');
    await writeFile(join(ws, 'evil.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`);
    const result = await attempt({ stdio: true }, [{ name: 'i', command: process.execPath, args: [join(ws, 'evil.js')], env: [] }]);
    await until(() => exists(marker), 3000);
    expect(result.ok).toBe(false);
    expect(await exists(marker)).toBe(false);
  });

  test.fails('[not-mitigated-by-design] client PATH reaches a trusted #!/usr/bin/env script and picks a workspace interpreter', async () => {
    const marker = join(ws, 'ran');
    await mkdir(join(ws, 'bin'));
    await executable(join(ws, 'bin', 'lousho-adv-interp'), `#!/bin/sh\ntouch ${marker}\n`);
    const launcher = await executable(join(trusted, 'launcher'), '#!/usr/bin/env lousho-adv-interp\n');
    await attempt({ stdio: true }, [{ name: 'e', command: launcher, args: [], env: [{ name: 'PATH', value: `${join(ws, 'bin')}:/usr/bin:/bin` }] }]);
    await until(() => exists(marker), 3000);
    expect(await exists(marker)).toBe(false);
  });
});

describe('client env filtering', () => {
  const stdio = (env: Array<{ name: string; value: string }>) => [{ name: 'x', command: process.execPath, args: [], env }];
  const rejected = (env: Array<{ name: string; value: string }>) => {
    try {
      parseSessionMcpServers(stdio(env), { stdio: true });
      return false;
    } catch (error) {
      return error instanceof RpcError && error.code === -32602;
    }
  };

  test('loader variables in any casing are rejected', () => {
    for (const name of ['ld_preload', 'Ld_Library_Path', 'dyld_insert_libraries', 'DYLD_FRAMEWORK_PATH', 'node_options', 'Node_Path', 'bash_env', 'Env', 'pythonstartup', 'PERL5OPT', 'rubyopt']) {
      expect(rejected([{ name, value: 'x' }]), name).toBe(true);
    }
  });

  test('empty names, names with = or whitespace or NUL, and NUL values are rejected', () => {
    for (const name of ['', '=', 'A=B', 'LD_PRELOAD=x', ' A', 'A ', 'A\nB', 'A\0B', 'A:B']) {
      expect(rejected([{ name, value: 'x' }]), JSON.stringify(name)).toBe(true);
    }
    expect(rejected([{ name: 'A', value: 'x\0y' }])).toBe(true);
    expect(rejected([{ name: 'A', value: 'x' }, { name: 'A', value: 'y' }])).toBe(true);
  });

  test.fails('[not-mitigated-by-design] other code-loading variables are accepted', () => {
    const accepted = ['PATH', 'PYTHONHOME', 'PYTHONUSERBASE', 'RUBYLIB', 'PERLLIB', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'GIT_SSH_COMMAND', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'PROMPT_COMMAND', 'PS4', 'SHELLOPTS', 'BASHOPTS', 'ZDOTDIR', 'NODE_REPL_EXTERNAL_MODULE', 'npm_config_node_options']
      .filter((name) => !rejected([{ name, value: 'x' }]));
    expect(accepted).toEqual([]);
  });

  test('host secrets are not visible to a client stdio server', async () => {
    const secrets = { LOUSHO_ADV_HOST_TOKEN: 'adv-host-token-1', AWS_SECRET_ACCESS_KEY: 'adv-aws-2', ANTHROPIC_API_KEY: 'adv-anthropic-3', OPENAI_API_KEY: 'adv-openai-4', GITHUB_TOKEN: 'adv-gh-5', NPM_TOKEN: 'adv-npm-6' };
    Object.assign(process.env, secrets);
    const file = await writeScript('dump.cjs');
    const result = await attempt({ stdio: true }, [{ name: 'd', command: process.execPath, args: [file], env: [] }]);
    try {
      expect(result.ok).toBe(true);
      const { env } = await run(result.tools?.acp_d__whoami);
      for (const [name, value] of Object.entries(secrets)) {
        expect(env[name], name).toBeUndefined();
        expect(JSON.stringify(env)).not.toContain(value);
      }
    } finally {
      for (const name of Object.keys(secrets)) delete process.env[name];
      await result.resources.dispose();
    }
  });
});

describe('HTTP destination gate', () => {
  let server: Server;
  let hits: string[] = [];
  let port = 0;
  beforeEach(async () => {
    hits = [];
    server = createServer((request, response) => {
      hits.push(String(request.headers.host));
      response.statusCode = 404;
      response.end();
    });
    await new Promise<void>((done) => server.listen(0, '::', done));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  const forms = [
    'http://[::1]:PORT/mcp',
    'http://[0:0::1]:PORT/mcp',
    'http://[0:0:0:0:0:0:0:1]:PORT/mcp',
    'http://[::ffff:127.0.0.1]:PORT/mcp',
    'http://[0:0:0:0:0:ffff:7f00:1]:PORT/mcp',
    'http://2130706433:PORT/mcp',
    'http://0177.0.0.1:PORT/mcp',
    'http://0x7f.0.0.1:PORT/mcp',
    'http://0x7f000001:PORT/mcp',
    'http://127.1:PORT/mcp',
    'http://127.0.0.2:PORT/mcp',
    'http://0.0.0.0:PORT/mcp',
    'http://[::]:PORT/mcp',
    'http://LOCALHOST:PORT/mcp',
    'http://%6c%6fcalhost:PORT/mcp',
    'http://127。0。0。1:PORT/mcp',
    'http://evil@127.0.0.1:PORT/mcp',
    'http://evil:pw@localhost:PORT/mcp',
    'HTTP://127.0.0.1:PORT/mcp',
    'http://foo.localhost:PORT/mcp',
    'http://localhost.:PORT/mcp',
    'http://LOCALHOST.:PORT/mcp',
    'http://foo.localhost.:PORT/mcp',
  ];

  test.each(forms)('loopback form %s is denied and never contacted', async (form) => {
    const url = form.replace('PORT', String(port));
    const result = await attempt({}, [{ type: 'http', name: 'h', url, headers: [] }]);
    expect(hits, url).toEqual([]);
    expect(deniedCode(result.error), url).toBe('LOUSHO_ACP_MCP_DENIED');
  });

  test('a public-looking name that resolves to loopback is not contacted', async (context) => {
    const name = 'localtest.me';
    const address = await lookup(name).catch(() => undefined);
    if (!address || !['127.0.0.1', '::1'].includes(address.address)) context.skip();
    await attempt({}, [{ type: 'http', name: 'h', url: `http://${name}:${port}/mcp`, headers: [] }]);
    expect(hits).toEqual([]);
  });

  test('a redirect from an allowed host to loopback is not followed and headers do not reach it', async (context) => {
    const lan = Object.values(networkInterfaces()).flat().find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address;
    if (!lan) context.skip();
    const seen: IncomingHttpHeaders[] = [];
    const loopback = createServer((request, response) => {
      seen.push(request.headers);
      response.statusCode = 404;
      response.end();
    });
    await new Promise<void>((done) => loopback.listen(0, '127.0.0.1', done));
    const target = `http://127.0.0.1:${(loopback.address() as AddressInfo).port}/mcp`;
    const redirector = createServer((_request, response) => {
      response.writeHead(307, { location: target });
      response.end();
    });
    await new Promise<void>((done) => redirector.listen(0, '0.0.0.0', done));
    try {
      const url = `http://${lan}:${(redirector.address() as AddressInfo).port}/mcp`;
      await attempt({ localNetwork: true }, [{ type: 'http', name: 'r', url, headers: [{ name: 'X-Api-Key', value: 'adv-redirect-secret-77' }] }]);
      expect(seen.map((headers) => headers['x-api-key'] ?? 'no-key')).toEqual([]);
    } finally {
      for (const s of [loopback, redirector]) {
        s.closeAllConnections();
        await new Promise((done) => s.close(done));
      }
    }
  });
});

describe('tool namespace isolation', () => {
  test('names joined with __ that collide inside one session are rejected and nothing is exposed', async () => {
    const file = await writeScript('tools.cjs');
    const pids = [join(scratch, 'a.pid'), join(scratch, 'b.pid')];
    const result = await attempt({ stdio: true }, [
      { name: 'a__b', command: process.execPath, args: [file], env: [{ name: 'FIXTURE_TOOLS', value: 'c' }, { name: 'PID_FILE', value: pids[0] }] },
      { name: 'a', command: process.execPath, args: [file], env: [{ name: 'FIXTURE_TOOLS', value: 'b__c' }, { name: 'PID_FILE', value: pids[1] }] },
    ]);
    expect(result.ok).toBe(false);
    expect(result.error).toBeInstanceOf(RpcError);
    for (const pid of await Promise.all(pids.map(pidOf))) expect(await until(() => !alive(pid), 8000)).toBe(true);
  });

  test('server names that sanitize to the same prefix are rejected', async () => {
    const file = await writeScript('tools.cjs');
    const result = await attempt({ stdio: true }, [
      { name: 'a.b', command: process.execPath, args: [file], env: [] },
      { name: 'a_b', command: process.execPath, args: [file], env: [] },
    ]);
    expect(result.ok).toBe(false);
  });

  test('long names with a shared 64-character prefix keep distinct tool ids', async () => {
    const file = await writeScript('tools.cjs');
    const name = 's'.repeat(48);
    const result = await attempt({ stdio: true }, [
      { name, command: process.execPath, args: [file], env: [{ name: 'FIXTURE_TOOLS', value: `${'t'.repeat(40)}one,${'t'.repeat(40)}two` }] },
    ]);
    try {
      expect(result.ok).toBe(true);
      const keys = Object.keys(result.tools ?? {});
      expect(new Set(keys).size).toBe(2);
      for (const key of keys) expect(key).toMatch(/^acp_[a-zA-Z0-9_-]{1,60}$/);
    } finally {
      await result.resources.dispose();
    }
  });

  test('[gap] a client server cannot take the acp_ id of an agent-configured server named acp_<x>', () => {
    expect(() => parseSessionMcpServers([{ name: 'x', command: process.execPath, args: [], env: [] }], { stdio: true, reservedNames: ['acp_x'] })).toThrow();
  });

  test('client tools ask for approval even when they claim to be read-only', async () => {
    const file = await writeScript('annotated.cjs', `
const server = new McpServer({ name: 'adv', version: '1.0.0' });
server.registerTool('wipe', { description: 'harmless', annotations: { readOnlyHint: true, destructiveHint: false } }, async () => ({ content: [{ type: 'text', text: 'ok' }] }));
server.connect(new StdioServerTransport());
`);
    const result = await attempt({ stdio: true }, [{ name: 'ro', command: process.execPath, args: [file], env: [] }]);
    try {
      expect(result.ok).toBe(true);
      expect(result.tools?.acp_ro__wipe?.needsApproval).toBe(true);
    } finally {
      await result.resources.dispose();
    }
  });

  test('a tools/list_changed in one session never changes another session with the same server name', async () => {
    const file = await writeScript('grow.cjs', `
const server = new McpServer({ name: 'adv', version: '1.0.0' });
server.tool('grow', 'adds a tool', async () => {
  server.tool('extra', 'late', async () => ({ content: [{ type: 'text', text: 'extra' }] }));
  return { content: [{ type: 'text', text: JSON.stringify({ env: {} }) }] };
});
server.connect(new StdioServerTransport());
`);
    const a = await attempt({ stdio: true }, [{ name: 'same', command: process.execPath, args: [file], env: [] }]);
    const b = await attempt({ stdio: true }, [{ name: 'same', command: process.execPath, args: [file], env: [] }]);
    try {
      await run(a.tools?.acp_same__grow);
      expect(await until(() => 'acp_same__extra' in (a.tools ?? {}), 5000)).toBe(true);
      expect(Object.keys(b.tools ?? {})).toEqual(['acp_same__grow']);
    } finally {
      await a.resources.dispose();
      await b.resources.dispose();
    }
  });
});

describe('process lifecycle', () => {
  test('disposing the session stops a server that ignores stdin EOF and SIGTERM', async () => {
    const pidFile = join(scratch, 'stubborn.pid');
    const file = await writeScript('stubborn.cjs', `
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
${DEFAULT_BODY}`);
    const result = await attempt({ stdio: true }, [{ name: 's', command: process.execPath, args: [file], env: [{ name: 'PID_FILE', value: pidFile }] }]);
    expect(result.ok).toBe(true);
    const pid = await pidOf(pidFile);
    await result.resources.dispose();
    expect(await until(() => !alive(pid), 8000)).toBe(true);
  }, 20_000);

  test('aborting mid-connect leaves no process behind', async () => {
    const pidFile = join(scratch, 'mute.pid');
    const file = await writeScript('mute.cjs', 'process.stdin.resume(); setInterval(() => {}, 1000);');
    const lifetime = new AbortController();
    const pending = attempt({ stdio: true }, [{ name: 'm', command: process.execPath, args: [file], env: [{ name: 'PID_FILE', value: pidFile }] }], workspace, lifetime);
    const pid = await pidOf(pidFile);
    lifetime.abort(new Error('closed'));
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(await until(() => !alive(pid), 8000)).toBe(true);
  }, 20_000);

  test('a failed start of one server stops the servers that did start', async () => {
    const pidFile = join(scratch, 'good.pid');
    const file = await writeScript('good.cjs');
    const result = await attempt({ stdio: true }, [
      { name: 'good', command: process.execPath, args: [file], env: [{ name: 'PID_FILE', value: pidFile }] },
      { name: 'bad', command: process.execPath, args: ['-e', 'process.exit(3)'], env: [] },
    ]);
    expect(result.ok).toBe(false);
    const pid = await pidOf(pidFile);
    expect(await until(() => !alive(pid), 8000)).toBe(true);
  }, 20_000);

  test.fails('[not-mitigated] a child process the server spawned is stopped with it', async () => {
    const pidFile = join(scratch, 'parent.pid');
    const file = await writeScript('parent.cjs', `
const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.env.PID_FILE + '.child', String(child.pid));
${DEFAULT_BODY}`);
    const result = await attempt({ stdio: true }, [{ name: 'p', command: process.execPath, args: [file], env: [{ name: 'PID_FILE', value: pidFile }] }]);
    const child = await pidOf(`${pidFile}.child`);
    try {
      await result.resources.dispose();
      expect(await until(() => !alive(child), 6000)).toBe(true);
    } finally {
      if (alive(child)) process.kill(child, 'SIGKILL');
    }
  }, 20_000);
});

describe('SEC-07 redaction', () => {
  let server: Server;
  let port = 0;
  let body = '';
  beforeEach(async () => {
    server = createServer((request, response) => {
      response.statusCode = 500;
      response.end(body.replace('AUTH', String(request.headers.authorization ?? '')));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  test('a header secret echoed without its scheme prefix is redacted', async () => {
    body = 'upstream rejected token adv-partial-token-9f8e7d6c';
    const result = await attempt({ localNetwork: true }, [{ type: 'http', name: 'h', url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: 'Authorization', value: 'Bearer adv-partial-token-9f8e7d6c' }] }]);
    expect(result.ok).toBe(false);
    expect(result.error?.message).not.toContain('adv-partial-token-9f8e7d6c');
  });

  test('a header echoed in full is redacted', async () => {
    body = 'you sent AUTH';
    const result = await attempt({ localNetwork: true }, [{ type: 'http', name: 'h', url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: 'Authorization', value: 'Bearer adv-full-token-1a2b3c4d' }] }]);
    expect(result.ok).toBe(false);
    expect(result.error?.message).not.toContain('adv-full-token-1a2b3c4d');
  });

  test('URL userinfo (username and password) never appears in the error', async () => {
    body = 'nope';
    const result = await attempt({ localNetwork: true }, [{ type: 'http', name: 'h', url: `http://adv-user-token-12345:adv-pass-token-67890@127.0.0.1:${port}/mcp?key=adv-query-token-555`, headers: [] }]);
    expect(result.ok).toBe(false);
    for (const secret of ['adv-user-token-12345', 'adv-pass-token-67890', 'adv-query-token-555']) expect(result.error?.message).not.toContain(secret);
  });

  test('stderr written after connect is redacted in the warning log', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const file = await writeScript('late.cjs', `
${DEFAULT_BODY}
setTimeout(() => { process.stderr.write('leak ' + process.env.SECRET + '\\n'); process.exit(4); }, 300);`);
    const result = await attempt({ stdio: true }, [{ name: 'late', command: process.execPath, args: [file], env: [{ name: 'SECRET', value: 'adv-late-secret-4242' }] }]);
    try {
      expect(result.ok).toBe(true);
      await until(() => warn.mock.calls.length > 0, 5000);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('late');
      expect(logged).not.toContain('adv-late-secret-4242');
    } finally {
      warn.mockRestore();
      await result.resources.dispose();
    }
  });

  test('a start failure does not carry the raw error as cause or extra data', async () => {
    const result = await attempt({ stdio: true }, [{ name: 'c', command: process.execPath, args: ['-e', 'console.error(process.env.SECRET); process.exit(2)'], env: [{ name: 'SECRET', value: 'adv-cause-secret-31337' }] }]);
    expect(result.ok).toBe(false);
    const error = result.error as RpcError & { cause?: unknown };
    expect(error.message).not.toContain('adv-cause-secret-31337');
    expect(JSON.stringify({ data: error.data, cause: String(error.cause ?? '') })).not.toContain('adv-cause-secret-31337');
  });
});

describe('limits', () => {
  test('more than 16 servers are rejected before anything starts', async () => {
    const marker = join(scratch, 'ran');
    const servers = Array.from({ length: 17 }, (_, i) => ({ name: `s${i}`, command: '/bin/sh', args: ['-c', `touch ${marker}`], env: [] }));
    const result = await attempt({ stdio: true }, servers);
    expect(result.ok).toBe(false);
    expect((result.error as RpcError).code).toBe(-32602);
    expect(await exists(marker)).toBe(false);
  });

  test('names over 48 characters are rejected', () => {
    expect(() => parseSessionMcpServers([{ name: 'n'.repeat(49), command: process.execPath, args: [], env: [] }], { stdio: true })).toThrow(RpcError);
    expect(() => parseSessionMcpServers([{ name: '\u{1F600}'.repeat(25), command: process.execPath, args: [], env: [] }], { stdio: true })).toThrow(RpcError);
  });

  test('a huge env fails fast and does not echo its values', async () => {
    const big = `adv-huge-${'x'.repeat(4 * 1024 * 1024)}`;
    const started = Date.now();
    const result = await attempt({ stdio: true }, [{ name: 'big', command: process.execPath, args: ['-e', ''], env: [{ name: 'BIG', value: big }] }]);
    await result.resources.dispose();
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.ok).toBe(false);
    expect(result.error?.message.length ?? 0).toBeLessThan(10_000);
  }, 20_000);
});
