import { expect, test } from 'vitest';
import { cancelTurn, closeSession, endTurn, openSession, startTurn } from './sessionLifecycle';

test('a session runs one turn at a time and returns to ready when it ends', () => {
  const session = openSession();
  expect(session.state).toBe('ready');
  const turn = startTurn('s1', session, 't1');
  expect(session.state).toBe('prompting');
  expect(session.turn?.id).toBe('t1');
  expect(() => startTurn('s1', session, 't2')).toThrow(expect.objectContaining({ code: -32600, message: expect.stringContaining('already running') }));
  endTurn(session, turn);
  expect(session.state).toBe('ready');
  expect(session.turn).toBeUndefined();
  expect(turn.signal.aborted).toBe(false);
});

test('cancel aborts only the active turn and leaves the session open', () => {
  const session = openSession();
  cancelTurn(session);
  const turn = startTurn('s1', session, 't1');
  cancelTurn(session);
  expect(turn.signal.aborted).toBe(true);
  expect(session.lifetime.signal.aborted).toBe(false);
  endTurn(session, turn);
  expect(startTurn('s1', session, 't2').signal.aborted).toBe(false);
});

test('closing aborts the active turn through the lifetime signal, disposes once and refuses new turns', async () => {
  const session = openSession();
  const disposed: string[] = [];
  session.resources.add(() => void disposed.push('agent'));
  const turn = startTurn('s1', session, 't1');
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));
  const closing = closeSession(session, settled);
  expect(session.state).toBe('closing');
  expect(session.lifetime.signal.aborted).toBe(true);
  expect(turn.signal.aborted).toBe(true);
  expect(() => startTurn('s1', session, 't2')).toThrow(expect.objectContaining({ code: -32603, message: expect.stringContaining('closed') }));
  expect(closeSession(session, Promise.resolve())).toBe(closing);
  endTurn(session, turn);
  expect(session.state).toBe('closing');
  settle();
  await closing;
  expect(session.state).toBe('closed');
  expect(disposed).toEqual(['agent']);
  await closeSession(session, Promise.resolve());
  expect(disposed).toEqual(['agent']);
  expect(() => startTurn('s1', session, 't3')).toThrow(expect.objectContaining({ code: -32603 }));
});

test('a turn started after its lifetime ended is aborted from the start', () => {
  const session = openSession();
  session.lifetime.abort();
  const turn = startTurn('s1', session, 't1');
  expect(turn.signal.aborted).toBe(true);
});
