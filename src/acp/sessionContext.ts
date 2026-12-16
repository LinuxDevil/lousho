import type { SimpleAgent } from '../createAgent';
import type { NamedToolDescriptor } from '../types';
import type { AcpClientBridge } from './acpClientTools';

/** Which MCP servers listed by the client in `session/new` a factory-mode session may connect. */
export interface SessionMcpPolicy {
  /** Launch stdio servers the client lists; they run without a sandbox, with this process's authority. Default `false`. */
  stdio?: boolean;
  /** Allow HTTP servers on loopback, link-local or private addresses, and names that resolve to them. Default `false`. */
  localNetwork?: boolean;
  /** Allow stdio executables inside the session workspace, the temp directory or a world-writable directory. Default `false`. */
  workspaceExecutables?: boolean;
  /** MCP server names the agent configures itself; a client server cannot reuse one. */
  reservedNames?: readonly string[];
}

/** The ACP session a dedicated agent is built for. */
export interface AgentSessionContext {
  /** The ACP session id. */
  sessionId: string;
  /** The session's workspace. */
  workspace: {
    /** Absolute working directory the client opened the session in. */
    cwd: string;
    /** Directories the session's agent may use. */
    allowedRoots: string[];
  };
  /** Aborted when the session ends. */
  lifetimeSignal: AbortSignal;
  /** Tools of the session's own MCP servers, keyed `acp_<server>__<tool>`; their connections close with the session. */
  mcpTools?: Record<string, NamedToolDescriptor>;
  /**
   * The ACP client (the editor) as seen from this session, for `createAcpFsTools()` and `createAcpTerminalTools()`:
   * its `fs/*` and `terminal/*` methods, limited to what it advertised in `initialize`.
   */
  client: AcpClientBridge;
}

/** Builds the dedicated agent of one ACP session; the server owns it and closes it with the session. */
export type AgentFactory = (context: AgentSessionContext) => SimpleAgent | Promise<SimpleAgent>;

/** Agent source of `serveAcp()` that builds one dedicated agent per ACP session. */
export interface AcpAgentFactory {
  /** Builds each session's agent. */
  factory: AgentFactory;
  /** Accept the MCP servers the client lists in `session/new`; without it they are refused. */
  mcp?: SessionMcpPolicy;
}

export class OwnedResources {
  private readonly stack: Array<() => unknown> = [];
  private disposing?: Promise<void>;

  add(dispose: () => unknown): void {
    this.stack.push(dispose);
  }

  dispose(): Promise<void> {
    this.disposing ??= (async () => {
      for (const release of this.stack.splice(0).reverse()) {
        await Promise.resolve().then(release).catch(() => undefined);
      }
    })();
    return this.disposing;
  }
}
