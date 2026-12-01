import { constants } from 'node:fs';
import { access, readFile, stat } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { WorkspaceVerificationCheck, WorkspaceVerificationProfile } from './verifyWorkspace';
import { validateWorkspaceVerificationProfile } from './verifyWorkspace';

function npmScript(check: WorkspaceVerificationCheck): string | undefined {
  if (!/^npm(?:\.cmd|\.exe)?$/i.test(basename(check.executable))) return;
  if (['run', 'run-script'].includes(check.args[0] ?? '')) {
    if (!check.args[1] || check.args[1].startsWith('-')) throw new Error(`Check "${check.id}" needs an explicit npm script name.`);
    return check.args[1];
  }
  return ['test', 'start', 'stop', 'restart'].includes(check.args[0] ?? '') ? check.args[0] : undefined;
}

async function executableExists(cwd: string, executable: string): Promise<boolean> {
  const explicit = isAbsolute(executable) || /[/\\]/.test(executable);
  const paths = explicit ? [resolve(cwd, executable)] : (process.env.PATH ?? '').split(delimiter)
    .filter(Boolean).map((directory) => join(resolve(cwd, directory), executable));
  for (const candidate of paths) {
    const runnable = await Promise.all([stat(candidate), access(candidate, constants.X_OK)])
      .then(([entry]) => entry.isFile(), () => false);
    if (runnable) return true;
  }
  return false;
}

/** Pins npm scripts before a run and guards their command bodies and lifecycle scripts. */
export function workspaceVerificationReadiness(cwd: string, profile: WorkspaceVerificationProfile) {
  let baseline: Map<string, unknown> | undefined;
  let scriptNames: Set<string> | undefined;

  return async (check?: WorkspaceVerificationCheck): Promise<void> => {
    validateWorkspaceVerificationProfile(profile);
    const checks = check ? [check] : profile.checks;
    if (!scriptNames) scriptNames = new Set(profile.checks.flatMap((entry) => {
      const script = npmScript(entry);
      return script === undefined ? [] : [script];
    }));

    if (scriptNames.size) {
      const manifest = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> };
      const pinned = new Map<string, unknown>();
      for (const script of scriptNames) {
        const command = manifest.scripts?.[script];
        if (typeof command !== 'string' || !command.trim()) throw new Error(`Required npm script "${script}" is missing.`);
        for (const name of [`pre${script}`, script, `post${script}`]) pinned.set(name, manifest.scripts?.[name]);
      }
      if (baseline && !isDeepStrictEqual(baseline, pinned)) {
        throw new Error('Approved npm script definitions changed after the run started.');
      }
      baseline ??= pinned;
    }

    for (const entry of checks) {
      if (!(await executableExists(cwd, entry.executable))) {
        throw new Error(`Verification executable "${entry.executable}" for check "${entry.id}" is unavailable.`);
      }
    }
  };
}
