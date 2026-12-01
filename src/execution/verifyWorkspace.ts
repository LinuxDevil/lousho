import { runFileCommand } from '../tools/workspace/nodeProcess';
import { scrubSecrets } from './scrubSecrets';

/** An executable and literal arguments configured by the trusted host. */
export interface WorkspaceVerificationCheck {
  /** A unique identifier for the check within this profile. */
  id: string;
  /** Executable to start directly, without a shell. */
  executable: string;
  /** Arguments passed literally to the executable. */
  args: readonly string[];
  /** Maximum execution time. Defaults to 120 seconds. */
  timeoutMs?: number;
}

/** Versioned configuration for required workspace checks. */
export interface WorkspaceVerificationProfile {
  /** Profile format version. */
  version: 1;
  /** Required checks, in execution order. */
  checks: readonly WorkspaceVerificationCheck[];
  /** Additional agent turns allowed after failed checks. Defaults to one. */
  maxRepairs?: number;
}

/** Result of a single verification command. */
export interface WorkspaceCheckEvidence {
  /** The ID of the check that produced this result. */
  id: string;
  /** Observed process outcome. */
  status: 'passed' | 'failed' | 'timed_out' | 'unavailable' | 'cancelled';
  /** Process exit code, or null when no code was available. */
  exitCode: number | null;
  /** Elapsed time in milliseconds. */
  durationMs: number;
  /** Capped, scrubbed standard output. */
  stdout: string;
  /** Capped, scrubbed standard error or startup error. */
  stderr: string;
}

/** A pass through the checks for one workspace fingerprint. */
export interface WorkspaceVerificationAttempt {
  /** Workspace fingerprint captured before the checks. */
  fingerprint: string;
  /** Evidence collected on this attempt. */
  checks: readonly WorkspaceCheckEvidence[];
}

/** Final verification outcome and supporting evidence. */
export interface WorkspaceVerificationReport {
  /** Overall result of the configured verification checks. */
  status: 'verified' | 'unverified' | 'blocked' | 'failed' | 'cancelled';
  /** Why the workspace did not earn verified status, when applicable. */
  reason?: 'no-checks' | 'workspace-changed' | 'checks-failed' | 'repair-incomplete' | 'check-unavailable';
  /** Attempts in chronological order. */
  attempts: readonly WorkspaceVerificationAttempt[];
}

/** Inputs and callbacks for workspace verification. */
export interface VerifyWorkspaceOptions {
  /** A workspace approved for execution by the caller. */
  cwd: string;
  /** The host-approved verification profile. */
  profile: WorkspaceVerificationProfile;
  /** Include tracked and untracked inputs that affect verification, excluding generated output. */
  fingerprint: (signal?: AbortSignal) => Promise<string>;
  /** Use the same workspace and agent session for a bounded repair turn. */
  repair?: (attempt: Readonly<WorkspaceVerificationAttempt>, signal?: AbortSignal) => Promise<void | false>;
  /** Cancels the running process and prevents further checks or repairs. */
  signal?: AbortSignal;
  /** Environment overrides for checks. Model and connector credentials are not inherited by default. */
  env?: NodeJS.ProcessEnv;
  /** Rechecks host-approved prerequisites immediately before executing a check. */
  ensureReady?: (check?: WorkspaceVerificationCheck) => Promise<void>;
  /** Receives each check result with its one-based attempt number. */
  onCheck?: (event: { attempt: number; fingerprint: string; check: WorkspaceCheckEvidence }) => void;
}

async function executeCheck(
  check: WorkspaceVerificationCheck,
  { cwd, env, signal, ensureReady }: VerifyWorkspaceOptions
): Promise<WorkspaceCheckEvidence> {
  const start = performance.now();
  try {
    await ensureReady?.(check);
    const result = await runFileCommand(check.executable, check.args, {
      cwd,
      env: Object.fromEntries(
        Object.entries({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env })
          .filter((entry): entry is [string, string] => entry[1] !== undefined)
      ),
      maxOutputBytes: 4096,
      timeoutMs: check.timeoutMs ?? 120_000,
      signal,
    });
    const status = result.aborted ? 'cancelled' : result.timedOut ? 'timed_out' : result.exitCode === 0 ? 'passed' : 'failed';
    return {
      id: check.id, status, exitCode: result.exitCode, durationMs: performance.now() - start,
      stdout: scrubSecrets(result.stdout), stderr: scrubSecrets(result.stderr),
    };
  } catch (error) {
    return {
      id: check.id, status: 'unavailable', exitCode: null, durationMs: performance.now() - start,
      stdout: '', stderr: scrubSecrets(String(error)),
    };
  }
}

/** Rejects malformed or unsupported host verification profiles. */
export function validateWorkspaceVerificationProfile(profile: WorkspaceVerificationProfile): void {
  const maxRepairs = profile?.maxRepairs ?? 1;
  if (profile?.version !== 1 || !Array.isArray(profile.checks) || !Number.isSafeInteger(maxRepairs) || maxRepairs < 0) {
    throw new Error('Expected verification profile version 1 and a non-negative integer repair limit.');
  }
  const ids = new Set<string>();
  for (const check of profile.checks) {
    if (!check || typeof check.id !== 'string' || !check.id || ids.has(check.id) ||
        typeof check.executable !== 'string' || !check.executable || !Array.isArray(check.args) ||
        check.args.some((argument: unknown) => typeof argument !== 'string' || argument.includes('\0')) ||
        (check.timeoutMs !== undefined && (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 1 || check.timeoutMs > 2_147_483_647))) {
      throw new Error('Verification checks require unique IDs, executables and valid timeouts.');
    }
    ids.add(check.id);
  }

}

/** Checks the current workspace after an agent turn and optionally repairs failed checks. */
export async function verifyWorkspace(options: VerifyWorkspaceOptions): Promise<WorkspaceVerificationReport> {
  const { profile, fingerprint, signal, repair } = options;
  validateWorkspaceVerificationProfile(profile);
  const maxRepairs = profile.maxRepairs ?? 1;

  const attempts: WorkspaceVerificationAttempt[] = [];
  if (signal?.aborted) return { status: 'cancelled', attempts };
  if (profile.checks.length === 0) return { status: 'unverified', reason: 'no-checks', attempts };

  for (let index = 0; index <= maxRepairs; index++) {
    const before = await fingerprint(signal);
    const checks: WorkspaceCheckEvidence[] = [];
    for (const check of profile.checks) {
      if (signal?.aborted) break;
      const evidence = await executeCheck(check, options);
      checks.push(evidence);
      options.onCheck?.({ attempt: index + 1, fingerprint: before, check: evidence });
    }
    const attempt = { fingerprint: before, checks };
    attempts.push(attempt);
    if (signal?.aborted) return { status: 'cancelled', attempts };
    const after = await fingerprint(signal);
    if (signal?.aborted) return { status: 'cancelled', attempts };
    if (checks.some((check) => check.status === 'unavailable')) return { status: 'blocked', reason: 'check-unavailable', attempts };
    if (after !== before) return { status: 'unverified', reason: 'workspace-changed', attempts };
    if (checks.every((check) => check.status === 'passed')) return { status: 'verified', attempts };

    if (!repair || index === maxRepairs || !checks.some((check) => check.status === 'failed')) break;
    try {
      if ((await repair(attempt, signal)) === false && !signal?.aborted) {
        return { status: 'unverified', reason: 'repair-incomplete', attempts };
      }
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
    if (signal?.aborted) return { status: 'cancelled', attempts };
  }
  return { status: 'failed', reason: 'checks-failed', attempts };
}
