import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { expect, test } from 'vitest';
import { mockModel, type MockTurn } from '../testing';
import { runCodingTask } from './runCodingTask';

const apply: MockTurn = ({ messages }) => {
  const proposal = messages.filter((message) => message.toolName === 'propose_edit').at(-1);
  return { toolCalls: [{ name: 'apply_edit', args: { proposalId: JSON.parse(String(proposal?.content)).proposalId } }] };
};

test('headless coding does not apply a proposal without approval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lousho-denial-'));
  const file = join(root, 'page.tsx');
  try {
    await writeFile(file, 'old');
    const outcome = await runCodingTask({
      root, task: 'Update page.', agent: { provider: mockModel([
        { toolCalls: [{ name: 'propose_edit', args: { path: 'page.tsx', old_text: 'old', new_text: 'new' } }] },
        apply, 'Done.',
      ]) },
    });
    expect(outcome.status).toBe('unverified');
    expect(await readFile(file, 'utf8')).toBe('old');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const nextFixture = process.env.LOUSH_NEXT_FIXTURE;
// The fixture is a local checkout with npm dependencies installed. Pin the clean
// starter commit and copy it so neither the user's checkout nor its index changes.
test.skipIf(!nextFixture)('repairs a real Next production build through the headless coding profile', async () => {
  const source = resolve(nextFixture!);
  const root = await mkdtemp(join(tmpdir(), 'lousho-next-repair-'));
  try {
    const archive = execFileSync('git', ['archive', '4852c813ebe4ea9bc9e8716956aecb6bfb2cef81'], { cwd: source });
    execFileSync('tar', ['-x', '-C', root], { input: archive });
    execFileSync('git', ['init', '-q'], { cwd: root });
    await symlink(join(source, 'node_modules'), join(root, 'node_modules'), 'junction');
    const file = join(root, 'app/page.tsx');
    const original = await readFile(file, 'utf8');
    const prefix = "import { useEffect } from 'react';\n";
    const broken = prefix + original.replace('export default function Home() {', 'export default function Home() {\n  useEffect(() => {}, []);');
    const provider = mockModel([
      { toolCalls: [{ name: 'propose_edit', args: { path: 'app/page.tsx', old_text: original, new_text: broken } }] },
      apply, 'Edited.',
      ({ messages }) => {
        expect(JSON.stringify(messages)).toMatch(/Server Component|useEffect/);
        return { toolCalls: [{
          name: 'propose_edit', args: {
            path: 'app/page.tsx', old_text: broken, new_text: original + '\n// Verified repair.\n',
          },
        }] };
      },
      apply, 'Repaired.',
    ]);
    const outcome = await runCodingTask({
      root, task: 'Exercise the build repair path.', agent: { provider }, approve: () => true,
      verification: {
        version: 1, maxRepairs: 1,
        checks: [{ id: 'build', executable: 'npm', args: ['run', 'build', '--', '--webpack'] }],
      },
    });
    expect(outcome.status).toBe('verified');
    expect(outcome.verification?.attempts.map(({ checks }) => checks[0]?.status)).toEqual(['failed', 'passed']);
    expect(await readFile(file, 'utf8')).toBe(original + '\n// Verified repair.\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);

test('cancellation while an edit awaits approval reports cancelled without writing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lousho-cancel-coding-'));
  const file = join(root, 'page.tsx');
  const controller = new AbortController();
  try {
    await writeFile(file, 'old');
    const outcome = await runCodingTask({
      root, task: 'Update page.', signal: controller.signal, agent: { provider: mockModel([
        { toolCalls: [{ name: 'propose_edit', args: { path: 'page.tsx', old_text: 'old', new_text: 'new' } }] },
        apply, 'Done.',
      ]) },
      approve: () => {
        controller.abort();
        return true;
      },
    });
    expect(outcome.status).toBe('cancelled');
    expect(await readFile(file, 'utf8')).toBe('old');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('headless coding accepts a workspace root relative to the process cwd', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lousho-relative-'));
  try {
    const outcome = await runCodingTask({
      root: relative(process.cwd(), root), task: 'Say hi.', agent: { provider: mockModel(['Hi.']) },
    });
    expect(outcome.status).toBe('unverified');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
