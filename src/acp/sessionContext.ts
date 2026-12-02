import type { SimpleAgent } from '../createAgent';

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
}

/** Builds the dedicated agent of one ACP session; the server owns it and closes it with the session. */
export type AgentFactory = (context: AgentSessionContext) => SimpleAgent | Promise<SimpleAgent>;

/** Agent source of `serveAcp()` that builds one dedicated agent per ACP session. */
export interface AcpAgentFactory {
  /** Builds each session's agent. */
  factory: AgentFactory;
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
