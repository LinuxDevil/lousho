import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { workspaceVerificationReadiness } from './workspaceVerificationReadiness';

test('pins the approved npm script and its lifecycle scripts before any checks run', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'lousho-readiness-'));
  const packagePath = join(cwd, 'package.json');
  try {
    const ensureReady = workspaceVerificationReadiness(cwd, {
      version: 1, checks: [{ id: 'build', executable: 'npm', args: ['run', 'build'] }],
    });
    await writeFile(packagePath, JSON.stringify({ scripts: {} }));
    await expect(ensureReady()).rejects.toThrow('Required npm script "build" is missing');
    await writeFile(packagePath, JSON.stringify({ scripts: { build: 'next build' } }));
    await ensureReady();
    await writeFile(packagePath, JSON.stringify({ scripts: { build: 'next build', prebuild: 'echo changed' } }));
    await expect(ensureReady()).rejects.toThrow('Approved npm script definitions changed');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('rejects missing executables at preflight', async () => {
  const ensureReady = workspaceVerificationReadiness(process.cwd(), {
    version: 1, checks: [{ id: 'build', executable: './lousho-nonexistent-verification-command', args: [] }],
  });
  await expect(ensureReady()).rejects.toThrow('is unavailable');
});
