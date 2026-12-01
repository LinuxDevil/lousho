import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { gitWorkspaceFingerprint } from './gitWorkspaceFingerprint';

const git = promisify(execFile);

test('fingerprints dirty and untracked files without including ignored generated output', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'lousho-git-fingerprint-'));
  try {
    await git('git', ['init', '-q'], { cwd });
    await writeFile(join(cwd, '.gitignore'), '/generated/\n');
    await writeFile(join(cwd, 'tracked.txt'), 'original');
    await git('git', ['add', '--', '.gitignore', 'tracked.txt'], { cwd });
    const clean = await gitWorkspaceFingerprint(cwd);
    await writeFile(join(cwd, 'tracked.txt'), 'dirty');
    const dirty = await gitWorkspaceFingerprint(cwd);
    expect(dirty).not.toBe(clean);
    await mkdir(join(cwd, 'generated'));
    await writeFile(join(cwd, 'generated', 'output'), 'ignored');
    expect(await gitWorkspaceFingerprint(cwd)).toBe(dirty);
    await writeFile(join(cwd, 'untracked.txt'), 'new');
    expect(await gitWorkspaceFingerprint(cwd)).not.toBe(dirty);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
