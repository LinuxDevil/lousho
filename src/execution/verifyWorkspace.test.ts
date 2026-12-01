import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { verifyWorkspace, type VerifyWorkspaceOptions } from './verifyWorkspace';

test('a Next.js client-boundary build failure requires a fresh check after repair', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'lousho-verify-'));
  try {
    await mkdir(join(cwd, 'app'));
    const page = join(cwd, 'app', 'page.tsx');
    const clean = 'export default function Page() { return null; }\n';
    const broken = "import { useEffect } from 'react';\n" + clean;
    await writeFile(page, clean);
    // Deterministic stand-in for the App Router compiler rule. CI does not need a Next.js install.
    const build = [
      "const source = require('node:fs').readFileSync('app/page.tsx', 'utf8');",
      "if (source.includes('useEffect') && !source.startsWith(JSON.stringify('use client'))) {",
      "  console.error('useEffect requires a Client Component'); process.exitCode = 1;",
      '}',
    ].join('\n');
    const fingerprint = async () => createHash('sha256').update(await readFile(page)).digest('hex');
    const observed: string[] = [];
    const options: VerifyWorkspaceOptions = {
      cwd, fingerprint,
      profile: {
        version: 1,
        checks: [
          { id: 'lint', executable: process.execPath, args: ['-e', 'process.exitCode = 0'] },
          { id: 'build', executable: process.execPath, args: ['-e', build] },
        ],
      },
      onCheck: ({ check }) => {
        observed.push(`${check.id}:${check.status}`);
      },
    };

    expect((await verifyWorkspace(options)).status).toBe('verified');
    observed.length = 0;
    await writeFile(page, broken);
    const report = await verifyWorkspace({
      ...options,
      repair: async (attempt) => {
        expect(attempt.checks[1]).toMatchObject({ status: 'failed', exitCode: 1 });
        expect(attempt.checks[1]?.stderr).toContain('useEffect requires a Client Component');
        await writeFile(page, '"use client";\n' + broken);
      },
    });

    expect(report.status).toBe('verified');
    expect(observed).toEqual(['lint:passed', 'build:failed', 'lint:passed', 'build:passed']);
    expect(report.attempts[0]?.fingerprint).not.toBe(report.attempts[1]?.fingerprint);
    expect(report.attempts[1]?.fingerprint).toBe(await fingerprint());
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test('a passing command cannot verify a workspace that changed during the check', async () => {
  let revision = 0;
  const result = await verifyWorkspace({
    cwd: process.cwd(),
    profile: { version: 1, checks: [{ id: 'build', executable: process.execPath, args: ['-e', ''] }] },
    fingerprint: async () => String(revision++),
  });
  expect(result).toMatchObject({ status: 'unverified', reason: 'workspace-changed' });
});


test('cancelled commands do not trigger repair', async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30);
  try {
    const result = await verifyWorkspace({
      cwd: process.cwd(),
      profile: { version: 1, checks: [{ id: 'build', executable: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }] },
      signal: controller.signal,
      fingerprint: async () => 'snapshot',
      repair: async () => { throw new Error('unexpected repair'); },
    });
    expect(result).toMatchObject({ status: 'cancelled', attempts: [{ checks: [{ status: 'cancelled' }] }] });
  } finally {
    clearTimeout(timer);
  }
});

test('an unavailable check never reports verified', async () => {
  const result = await verifyWorkspace({
    cwd: process.cwd(),
    profile: {
      version: 1,
      checks: [{ id: 'build', executable: join(process.cwd(), 'missing-build-executable'), args: [] }],
    },
    fingerprint: async () => 'snapshot',
  });
  expect(result).toMatchObject({ status: 'blocked', attempts: [{ checks: [{ status: 'unavailable' }] }] });
});
