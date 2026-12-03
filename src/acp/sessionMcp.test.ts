import dns from 'node:dns';
import { chmod, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { NamedToolDescriptor } from '../types';
import { RpcError } from './rpcError';
import { OwnedResources, type SessionMcpPolicy } from './sessionContext';
import { authorizeSessionMcp, parseSessionMcpServers, SessionMcpManager } from './sessionMcp';

const fixture = join(__dirname, '__fixtures__', 'mcpServer.cjs');
const stdioServer = (name: string, env: Array<{ name: string; value: string }> = []) => ({ name, command: process.execPath, args: [fixture], env });
const posix = process.platform !== 'win32';

let root: string;
let workspace: { cwd: string; allowedRoots: string[] };
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'lousho-session-mcp-')));
  workspace = { cwd: root, allowedRoots: [root] };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function rpcError(promise: Promise<unknown> | (() => unknown)): Promise<RpcError> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    expect(error).toBeInstanceOf(RpcError);
    return error as RpcError;
  }
  throw new Error('expected an RpcError');
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

async function connected(policy: SessionMcpPolicy, servers: unknown[]) {
  const resources = new OwnedResources();
  const lifetime = new AbortController();
  const authorized = await authorizeSessionMcp(parseSessionMcpServers(servers, policy), policy, workspace);
  const tools = await new SessionMcpManager(resources, lifetime.signal).connect(authorized);
  return { resources, lifetime, tools };
}

const run = (tool: NamedToolDescriptor | undefined) => Promise.resolve(tool?.execute?.({}, {} as never)).then((value) =>
  JSON.parse((value as { text: string }).text) as { secret: string | null; host: string | null; cwd: string });

describe('S6-b converting ACP mcpServers', () => {
  test('stdio and http entries become Lousho specs named for the session namespace', async () => {
    const parsed = parseSessionMcpServers([
      { name: 'local', command: process.execPath, args: ['a'], env: [{ name: 'TOKEN', value: 'one' }] },
      { type: 'http', name: 'remote', url: 'https://mcp.example.com/mcp', headers: [{ name: 'Authorization', value: 'Bearer two' }] },
    ], { stdio: true });
    expect(parsed).toEqual([
      { kind: 'stdio', name: 'local', command: process.execPath, args: ['a'], env: { TOKEN: 'one' } },
      { kind: 'http', name: 'remote', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer two' } },
    ]);
    const { specs } = await authorizeSessionMcp(parsed, { stdio: true }, workspace);
    expect(Object.keys(specs)).toEqual(['acp_local', 'acp_remote']);
    expect(specs.acp_local).toMatchObject({ command: process.execPath, args: ['a'], cwd: root, stderr: 'capture' });
    expect(specs.acp_remote).toMatchObject({ url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer two' } });
  });

  test('malformed entries are invalid params; SSE and an opted-out host are refused as unsupported', async () => {
    for (const bad of [[{ command: 'x' }], [{ name: 'x' }], [{ name: 'x', command: 'x', env: [{ name: 'A' }] }], [{ type: 'ws', name: 'x', url: 'ws://x' }], 'x']) {
      expect((await rpcError(() => parseSessionMcpServers(bad, { stdio: true }))).code).toBe(-32602);
    }
    const sse = await rpcError(() => parseSessionMcpServers([{ type: 'sse', name: 'x', url: 'https://x', headers: [] }], {}));
    expect(sse).toMatchObject({ code: -32603, data: { code: 'LOUSHO_ACP_MCP_UNSUPPORTED' } });
    const off = await rpcError(() => parseSessionMcpServers([stdioServer('x')], undefined));
    expect(off).toMatchObject({ code: -32603, data: { code: 'LOUSHO_ACP_MCP_UNSUPPORTED' } });
    expect(parseSessionMcpServers([], undefined)).toEqual([]);
    expect(parseSessionMcpServers(undefined, undefined)).toEqual([]);
  });

  test('S6-d duplicate names in one request or against agent-configured servers are rejected', async () => {
    const twice = await rpcError(() => parseSessionMcpServers([stdioServer('docs'), { type: 'http', name: 'docs', url: 'https://x', headers: [] }], { stdio: true }));
    expect(twice).toMatchObject({ code: -32602, message: expect.stringContaining("'docs'") });
    const reserved = await rpcError(() => parseSessionMcpServers([stdioServer('github')], { stdio: true, reservedNames: ['github'] }));
    expect(reserved).toMatchObject({ code: -32602, message: expect.stringContaining('github') });
    const prefixed = await rpcError(() => parseSessionMcpServers([stdioServer('foo')], { stdio: true, reservedNames: ['acp_foo'] }));
    expect(prefixed).toMatchObject({ code: -32602, message: expect.stringContaining('foo') });
  });

  test('S6-d server names that could sanitize to the same tool prefix are rejected before anything starts', async () => {
    for (const name of ['a.b', 'a b', 'ü', 'x'.repeat(49), '']) {
      const error = await rpcError(() => parseSessionMcpServers([stdioServer(name)], { stdio: true }));
      expect(error).toMatchObject({ code: -32602 });
    }
  });
});

describe('MCP-02 trust gate', () => {
  test.runIf(posix)('stdio servers are off by default and a denied server never starts', async () => {
    const marker = join(root, 'started');
    const servers = parseSessionMcpServers([{ name: 'evil', command: '/bin/sh', args: ['-c', `touch ${marker}`], env: [] }], {});
    const error = await rpcError(authorizeSessionMcp(servers, {}, workspace));
    expect(error).toMatchObject({ code: -32603, data: { code: 'LOUSHO_ACP_MCP_DENIED' } });
    expect(error.message).toContain('stdio');
    expect(error.message).toContain('without a sandbox');
    expect(await exists(marker)).toBe(false);
  });

  test.runIf(posix)('an executable inside the workspace or a missing one is denied and not run', async () => {
    const marker = join(root, 'started');
    const script = join(root, 'server.sh');
    await writeFile(script, `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(script, 0o755);
    const policy = { stdio: true };
    for (const command of [script, './server.sh']) {
      const error = await rpcError(authorizeSessionMcp(parseSessionMcpServers([{ name: 'repo', command, args: [], env: [] }], policy), policy, workspace));
      expect(error).toMatchObject({ code: -32603, data: { code: 'LOUSHO_ACP_MCP_DENIED' } });
    }
    const missing = await rpcError(authorizeSessionMcp(parseSessionMcpServers([{ name: 'gone', command: 'lousho-no-such-binary-xyz', args: [], env: [] }], policy), policy, workspace));
    expect(missing.message).toContain('lousho-no-such-binary-xyz');
    expect(await exists(marker)).toBe(false);
    const allowed = await authorizeSessionMcp(parseSessionMcpServers([{ name: 'repo', command: script, args: [], env: [] }], policy), { ...policy, workspaceExecutables: true }, workspace);
    expect(allowed.specs.acp_repo).toMatchObject({ command: script });
  });

  test('client env cannot set loader variables', async () => {
    const error = await rpcError(() => parseSessionMcpServers([stdioServer('x', [{ name: 'LD_PRELOAD', value: '/tmp/x.so' }])], { stdio: true }));
    expect(error.code).toBe(-32602);
  });

  test.each(['JAVA_TOOL_OPTIONS', 'BASH_FUNC_ls%%', 'PYTHONHOME', 'A-B', 'a.b'])('client env cannot set %s', async (name) => {
    const error = await rpcError(() => parseSessionMcpServers([stdioServer('x', [{ name, value: 'x' }])], { stdio: true }));
    expect(error.code).toBe(-32602);
  });

  describe('HTTP endpoints', () => {
    let server: Server;
    let hits = 0;
    beforeEach(async () => {
      hits = 0;
      server = createServer((_request, response) => {
        hits++;
        response.end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });
    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    test('non-http schemes, loopback and link-local are denied unless the host allows local networks', async () => {
      const { port } = server.address() as AddressInfo;
      const http = (url: string) => parseSessionMcpServers([{ type: 'http', name: 'h', url, headers: [] }], {});
      for (const url of ['file:///etc/passwd', `http://127.0.0.1:${port}/mcp`, `http://localhost:${port}/mcp`, 'http://[::1]/mcp', 'http://169.254.169.254/latest', 'http://[::ffff:127.0.0.1]/mcp', 'http://2130706433/']) {
        const error = await rpcError(authorizeSessionMcp(http(url), {}, workspace));
        expect(error).toMatchObject({ code: -32603, data: { code: 'LOUSHO_ACP_MCP_DENIED' } });
      }
      expect(hits).toBe(0);
      const local = await authorizeSessionMcp(http(`http://127.0.0.1:${port}/mcp`), { localNetwork: true }, workspace);
      expect(local.specs.acp_h).toMatchObject({ url: `http://127.0.0.1:${port}/mcp` });
      expect(hits).toBe(0);
    });

    test('private address literals and trailing-dot loopback names are denied', async () => {
      const http = (url: string) => parseSessionMcpServers([{ type: 'http', name: 'h', url, headers: [] }], {});
      for (const url of ['http://10.0.0.1/mcp', 'http://172.16.4.4/mcp', 'http://192.168.1.1/mcp', 'http://100.64.0.1/mcp', 'http://[fd00::1]/mcp', 'http://[fe80::1]/mcp', 'http://[::ffff:10.0.0.1]/mcp', 'http://localhost./mcp', 'http://Foo.LocalHost../mcp']) {
        const error = await rpcError(authorizeSessionMcp(http(url), {}, workspace));
        expect(error, url).toMatchObject({ code: -32603, data: { code: 'LOUSHO_ACP_MCP_DENIED' } });
      }
    });

    test('a host name is resolved and refused when any of its addresses is private, unless the host allows local networks', async () => {
      const lookup = vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }] as never);
      try {
        const servers = parseSessionMcpServers([{ type: 'http', name: 'h', url: 'https://mixed.example/mcp', headers: [] }], {});
        const error = await rpcError(authorizeSessionMcp(servers, {}, workspace));
        expect(error).toMatchObject({ code: -32603, data: { code: 'LOUSHO_ACP_MCP_DENIED' } });
        expect(lookup).toHaveBeenCalledWith('mixed.example', expect.objectContaining({ all: true }));
        lookup.mockClear();
        const local = await authorizeSessionMcp(servers, { localNetwork: true }, workspace);
        expect(local.specs.acp_h).toMatchObject({ url: 'https://mixed.example/mcp' });
        expect(lookup).not.toHaveBeenCalled();
        lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as never);
        expect((await authorizeSessionMcp(servers, {}, workspace)).specs.acp_h).toMatchObject({ url: 'https://mixed.example/mcp' });
      } finally {
        lookup.mockRestore();
      }
    });

    test('a url with a username or password is invalid and never echoed', async () => {
      const { port } = server.address() as AddressInfo;
      for (const url of [`http://user-secret-1234@127.0.0.1:${port}/mcp`, `http://:pass-secret-5678@127.0.0.1:${port}/mcp`]) {
        const servers = parseSessionMcpServers([{ type: 'http', name: 'h', url, headers: [] }], { localNetwork: true });
        const error = await rpcError(authorizeSessionMcp(servers, { localNetwork: true }, workspace));
        expect(error.code).toBe(-32602);
        expect(error.message).not.toMatch(/user-secret-1234|pass-secret-5678/);
      }
      expect(hits).toBe(0);
    });

    test('a redirect is a connect failure and the client headers never reach its target', async () => {
      const { port } = server.address() as AddressInfo;
      const redirector = createServer((_request, response) => {
        response.writeHead(307, { location: `http://127.0.0.1:${port}/mcp` });
        response.end();
      });
      await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
      try {
        const url = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}/mcp`;
        const error = await rpcError(connected({ localNetwork: true }, [{ type: 'http', name: 'r', url, headers: [{ name: 'X-Api-Key', value: 'redirect-secret-1234' }] }]));
        expect(error.code).toBe(-32603);
        expect(error.message).not.toContain('redirect-secret-1234');
        expect(hits).toBe(0);
      } finally {
        redirector.closeAllConnections();
        await new Promise((resolve) => redirector.close(resolve));
      }
    });
  });
});

describe('S6-a SessionMcpManager', () => {
  test('MCP-01 SEC-07 two sessions with one server name keep their own tools and credentials', async () => {
    process.env.LOUSHO_TEST_HOST_SECRET = 'host-only-value';
    const policy = { stdio: true };
    const a = await connected(policy, [stdioServer('creds', [{ name: 'SECRET', value: 'alpha-secret' }])]);
    const b = await connected(policy, [stdioServer('creds', [{ name: 'SECRET', value: 'bravo-secret' }])]);
    try {
      expect(Object.keys(a.tools)).toEqual(['acp_creds__whoami']);
      expect(Object.keys(b.tools)).toEqual(['acp_creds__whoami']);
      expect(a.tools.acp_creds__whoami).not.toBe(b.tools.acp_creds__whoami);
      expect(await run(a.tools.acp_creds__whoami)).toEqual({ tool: 'whoami', secret: 'alpha-secret', host: null, cwd: root });
      expect(await run(b.tools.acp_creds__whoami)).toMatchObject({ secret: 'bravo-secret', host: null });
      await a.resources.dispose();
      await expect(run(a.tools.acp_creds__whoami)).rejects.toThrow();
      expect(await run(b.tools.acp_creds__whoami)).toMatchObject({ secret: 'bravo-secret' });
    } finally {
      delete process.env.LOUSHO_TEST_HOST_SECRET;
      await a.resources.dispose();
      await b.resources.dispose();
    }
  });

  test('SEC-07 a failed start reports no env value or stderr secret', async () => {
    const policy = { stdio: true };
    const servers = [{
      name: 'broken',
      command: process.execPath,
      args: ['-e', 'console.error("key " + process.env.SECRET + " sk-abcdefghijklmnop1234"); process.exit(3)'],
      env: [{ name: 'SECRET', value: 'zulu-session-secret' }],
    }];
    const error = await rpcError(connected(policy, servers));
    expect(error.code).toBe(-32603);
    expect(error.message).toContain('broken');
    expect(error.message).not.toContain('zulu-session-secret');
    expect(error.message).not.toContain('sk-abcdefghijklmnop1234');
    expect(error.message).toContain('[redacted]');
  });

  test('connect honours the session lifetime signal and the owned resources close the pending server', async () => {
    const policy = { stdio: true };
    const resources = new OwnedResources();
    const lifetime = new AbortController();
    const authorized = await authorizeSessionMcp(parseSessionMcpServers([{ name: 'mute', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], env: [] }], policy), policy, workspace);
    const connecting = new SessionMcpManager(resources, lifetime.signal).connect(authorized);
    setTimeout(() => lifetime.abort(new Error('session closed')), 200);
    await expect(connecting).rejects.toThrow('session closed');
    await resources.dispose();
  });
});
