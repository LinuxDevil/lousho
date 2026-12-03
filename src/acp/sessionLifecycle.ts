import { RpcError } from './rpcError';
import { OwnedResources } from './sessionContext';

export type SessionState = 'ready' | 'prompting' | 'closing' | 'closed';

export interface ActiveTurn {
  readonly id: string;
  readonly controller: AbortController;
  readonly detach: () => void;
}

export interface SessionLifecycle {
  state: SessionState;
  readonly lifetime: AbortController;
  readonly resources: OwnedResources;
  turn?: ActiveTurn;
  closed?: Promise<void>;
}

export function openSession(): SessionLifecycle {
  return { state: 'ready', lifetime: new AbortController(), resources: new OwnedResources() };
}

export function startTurn(sessionId: string, session: SessionLifecycle, turnId: string): AbortController {
  if (session.state === 'closing' || session.state === 'closed') throw new RpcError(-32603, `Session '${sessionId}' is closed.`);
  if (session.state === 'prompting') throw new RpcError(-32600, `Session '${sessionId}' is already running a prompt.`);
  const controller = new AbortController();
  const lifetime = session.lifetime.signal;
  const stop = () => controller.abort(lifetime.reason);
  if (lifetime.aborted) stop();
  else lifetime.addEventListener('abort', stop, { once: true });
  session.turn = { id: turnId, controller, detach: () => lifetime.removeEventListener('abort', stop) };
  session.state = 'prompting';
  return controller;
}

export function endTurn(session: SessionLifecycle, controller: AbortController): void {
  if (session.turn?.controller !== controller) return;
  session.turn.detach();
  session.turn = undefined;
  if (session.state === 'prompting') session.state = 'ready';
}

export function cancelTurn(session: SessionLifecycle): void {
  session.turn?.controller.abort();
}

export function closeSession(session: SessionLifecycle, settled: Promise<unknown>): Promise<void> {
  session.closed ??= (async () => {
    session.state = 'closing';
    session.lifetime.abort();
    await Promise.allSettled([settled]);
    await session.resources.dispose();
    session.state = 'closed';
  })();
  return session.closed;
}
