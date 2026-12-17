import { expect, test } from 'vitest';
import { z } from 'zod';
import { createAgent } from '../createAgent';
import { memoryStore } from '../storage/agentStore';
import { mockModel } from '../testing';
import { defineTool } from '../tools/defineTool';
import { staleApprovalField } from './ApprovalGate';

const noteAgent = (ran: string[]) => createAgent({
  provider: mockModel([{ toolCalls: [{ name: 'write_note', args: { note: 'x' } }] }, 'done']),
  store: memoryStore(),
  tools: [defineTool({
    name: 'write_note',
    description: 'Writes a note',
    input: z.object({ note: z.string() }),
    needsApproval: true,
    execute: async ({ note }) => {
      ran.push(note);
      return 'Written';
    },
  })],
});

test('S5.2-a a pause records the turn it was raised in from the run metadata', async () => {
  const agent = noteAgent([]);
  const paused = await agent.send('go', { sessionId: 's1', metadata: { 'lousho.com/turnId': 'turn-1' } });
  expect((await agent.approvals.get(paused.approvalId!))?.binding).toMatchObject({ sessionId: 's1', toolName: 'write_note', turnId: 'turn-1' });
  const untracked = noteAgent([]);
  const plain = await untracked.send('go', { sessionId: 's1' });
  expect((await untracked.approvals.get(plain.approvalId!))?.binding).not.toHaveProperty('turnId');
});

test('S5.2-a a decision bound to another turn is refused as stale and the approval stays pending', async () => {
  const ran: string[] = [];
  const agent = noteAgent(ran);
  const paused = await agent.send('go', { sessionId: 's1', metadata: { 'lousho.com/turnId': 'turn-1' } });
  const pending = (await agent.approvals.get(paused.approvalId!))!;
  await expect(agent.approvals.resolve({ id: pending.id, approved: true, binding: { ...pending.binding, turnId: 'turn-2' } }))
    .rejects.toMatchObject({ code: 'LOUSHO_APPROVAL_STALE' });
  expect(ran).toEqual([]);
  expect((await agent.approvals.list()).map((approval) => approval.id)).toEqual([pending.id]);
  await agent.approvals.resolve({ id: pending.id, approved: true, binding: { ...pending.binding, turnId: 'turn-1' } });
  expect(ran).toEqual(['x']);
});

test('S5.2-a staleApprovalField compares the turn when the pause and the decision both name one', () => {
  const pending = { binding: { sessionId: 's', toolName: 't', resource: 'r', policyVersion: 'p', turnId: 'turn-1' } };
  expect(staleApprovalField(pending, { turnId: 'turn-1' })).toBeUndefined();
  expect(staleApprovalField(pending, { toolName: 't' })).toBeUndefined();
  expect(staleApprovalField(pending, { turnId: 'turn-2' })).toBe('turnId');
  expect(staleApprovalField(pending, { toolName: 'other', turnId: 'turn-1' })).toBe('toolName');
  expect(staleApprovalField({ binding: { toolName: 't', resource: 'r', policyVersion: 'p' } }, { turnId: 'turn-1' })).toBeUndefined();
});
