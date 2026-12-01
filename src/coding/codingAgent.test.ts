import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createAgent } from '../createAgent';
import { mockModel, type MockTurn } from '../testing';
import { createCodingAgentConfig } from './codingAgent';

const applyProposal: MockTurn = ({ messages }) => {
  const tool = messages.filter((message) => message.role === 'tool' && message.toolName === 'propose_edit').at(-1);
  const { proposalId } = JSON.parse(String(tool?.content));
  return { toolCalls: [{ name: 'apply_edit', args: { proposalId } }] };
};

test.each([false, true])('protects project files and applies only a current approved proposal (stale=%s)', async (stale) => {
  const root = await mkdtemp(join(tmpdir(), 'lousho-coding-'));
  const page = join(root, 'page.tsx');
  const manifest = join(root, 'package.json');
  await writeFile(page, 'unrelated user edit\nold');
  await writeFile(manifest, '{"scripts":{"build":"next build"}}');
  const provider = mockModel([
    { toolCalls: [{ name: 'propose_edit', args: { path: 'package.json', new_text: '{}' } }] },
    { toolCalls: [{ name: 'propose_edit', args: { path: 'page.tsx', new_text: 'overwrite' } }] },
    { toolCalls: [{ name: 'propose_edit', args: { path: 'page.tsx', old_text: 'old', new_text: 'new' } }] },
    applyProposal,
    'Done.',
  ]);
  const agent = createAgent(createCodingAgentConfig({ root, agent: { provider }, verificationChecks: ['build'] }));
  try {
    const paused = await agent.session().send('Change old to new.');
    expect(paused.finishReason).toBe('awaiting-approval');
    expect(await readFile(page, 'utf8')).toBe('unrelated user edit\nold');
    expect(JSON.stringify(provider.calls[1]?.messages)).toContain('separate package-manager operation');
    expect(JSON.stringify(provider.calls[2]?.messages)).toContain('already exists');
    if (stale) await writeFile(page, 'new user change\nold');
    await agent.approvals.resolve({ id: paused.approvalId!, approved: true });
    expect(await readFile(page, 'utf8')).toBe(stale ? 'new user change\nold' : 'unrelated user edit\nnew');
    if (stale) expect(JSON.stringify(provider.calls[4]?.messages)).toContain('Edit conflict');
    expect(await readFile(manifest, 'utf8')).toBe('{"scripts":{"build":"next build"}}');
  } finally {
    await agent.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('consumes only one of two proposals against the same file preimage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lousho-overlap-'));
  const file = join(root, 'page.tsx');
  await writeFile(file, 'old');
  const edits = (paths: string[]) => ({ toolCalls: paths.map((replacement) => ({
    name: 'propose_edit', args: { path: 'page.tsx', old_text: 'old', new_text: replacement },
  })) });
  const provider = mockModel([edits(['first', 'second']), ({ messages }) => ({
    toolCalls: messages.filter((m) => m.toolName === 'propose_edit').map((m) => ({
      name: 'apply_edit', args: { proposalId: JSON.parse(String(m.content)).proposalId },
    })),
  }), 'Done.']);
  const agent = createAgent(createCodingAgentConfig({ root, agent: { provider } }));
  try {
    const pending = await agent.session().send('Edit page.');
    expect(pending.approvalIds).toHaveLength(2);
    await agent.approvals.resolveAll(pending.approvalIds!.map((id) => ({ id, approved: true })));
    const changed = await readFile(file, 'utf8');
    expect(['first', 'second']).toContain(changed);
    expect(JSON.stringify(provider.calls[2]?.messages)).toContain('Edit conflict');
  } finally {
    await agent.close();
    await rm(root, { recursive: true, force: true });
  }
});
