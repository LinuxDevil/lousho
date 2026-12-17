import type { SessionNotification } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { AcpClientError } from './errors';
import { EventHub, normalizeUpdate } from './events';
import type { AcpClientEvent } from './events';

const ids = { sessionId: 'local-1', remoteSessionId: 'remote-1' };

function note(update: SessionNotification['update']): SessionNotification {
  return { sessionId: 'remote-1', update };
}

describe('normalizeUpdate', () => {
  it('maps message, thought and user chunks with both ids', () => {
    const content = { type: 'text' as const, text: 'hi' };
    expect(normalizeUpdate(note({ sessionUpdate: 'agent_message_chunk', content }), 'local-1')).toEqual({ type: 'message', role: 'agent', content, ...ids });
    expect(normalizeUpdate(note({ sessionUpdate: 'agent_thought_chunk', content }), 'local-1')).toMatchObject({ type: 'message', role: 'thought' });
    expect(normalizeUpdate(note({ sessionUpdate: 'user_message_chunk', content, messageId: 'm1' }), 'local-1')).toMatchObject({ role: 'user', messageId: 'm1' });
  });

  it('maps tool calls, tool call updates and plans', () => {
    expect(normalizeUpdate(note({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read', kind: 'read' }), 'local-1')).toEqual({
      type: 'tool_call',
      toolCall: { toolCallId: 't', title: 'Read', kind: 'read' },
      ...ids,
    });
    expect(normalizeUpdate(note({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed' }), 'local-1')).toEqual({
      type: 'tool_call_update',
      toolCall: { toolCallId: 't', status: 'completed' },
      ...ids,
    });
    const entries = [{ content: 'x', priority: 'low' as const, status: 'pending' as const }];
    expect(normalizeUpdate(note({ sessionUpdate: 'plan', entries }), 'local-1')).toEqual({ type: 'plan', entries, ...ids });
  });

  it('passes other updates through and keeps an unknown session unmapped', () => {
    const update = { sessionUpdate: 'current_mode_update' as const, currentModeId: 'code' };
    expect(normalizeUpdate(note(update), undefined)).toEqual({ type: 'update', update, sessionId: undefined, remoteSessionId: 'remote-1' });
  });
});

describe('EventHub', () => {
  const event: AcpClientEvent = { type: 'stop', stopReason: 'end_turn', ...ids };

  it('delivers to listeners and isolates a throwing one', () => {
    const hub = new EventHub();
    const seen: AcpClientEvent[] = [];
    hub.subscribe(() => {
      throw new Error('boom');
    });
    const off = hub.subscribe((value) => seen.push(value));
    hub.emit(event);
    off();
    hub.emit(event);
    expect(seen).toEqual([event]);
  });

  it('queues events for an iterator and ends it on close', async () => {
    const hub = new EventHub();
    const iterator = hub.iterate({ maxQueued: 10 });
    hub.emit(event);
    hub.emit({ ...event, sessionId: 'other' });
    hub.close();
    const seen: AcpClientEvent[] = [];
    for await (const value of iterator) seen.push(value);
    expect(seen).toHaveLength(2);
  });

  it('filters an iterator by local session id', async () => {
    const hub = new EventHub();
    const iterator = hub.iterate({ sessionId: 'local-1' });
    hub.emit({ ...event, sessionId: 'other' });
    hub.emit(event);
    hub.close();
    const seen: AcpClientEvent[] = [];
    for await (const value of iterator) seen.push(value);
    expect(seen).toEqual([event]);
  });

  it('ends a slow iterator with an overflow error instead of growing', async () => {
    const hub = new EventHub();
    const iterator = hub.iterate({ maxQueued: 2 });
    hub.emit(event);
    hub.emit(event);
    hub.emit(event);
    await expect(iterator.next()).rejects.toMatchObject({ code: 'event_queue_overflow' });
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
    expect(new AcpClientError('event_queue_overflow', 'x').code).toBe('event_queue_overflow');
  });

  it('wakes a waiting iterator and stops on return', async () => {
    const hub = new EventHub();
    const iterator = hub.iterate();
    const next = iterator.next();
    hub.emit(event);
    await expect(next).resolves.toEqual({ done: false, value: event });
    await iterator.return?.();
    hub.emit(event);
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });
});
