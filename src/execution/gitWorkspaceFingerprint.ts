import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, signal, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** Fingerprints Git-visible inputs, including current dirty and untracked files. */
export async function gitWorkspaceFingerprint(cwd: string, signal?: AbortSignal): Promise<string> {
  const root = await realpath(cwd);
  const gitRoot = (await git(root, ['rev-parse', '--show-toplevel'], signal)).trimEnd();
  if (root !== await realpath(gitRoot)) throw new Error('Verification requires the Git workspace root.');
  const entries = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], signal);
  const hash = createHash('sha256');
  for (const file of [...new Set(entries.split('\0').filter(Boolean))].sort()) {
    signal?.throwIfAborted();
    const path = resolve(root, file);
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    hash.update(JSON.stringify(file));
    if (!stat) {
      hash.update('missing\0');
      continue;
    }
    if (stat.isSymbolicLink()) {
      hash.update('symlink\0').update(JSON.stringify(await readlink(path)));
      continue;
    }
    if (!stat.isFile()) throw new Error(`Unsupported verification input: ${file}`);
    const actual = relative(root, await realpath(path));
    if (isAbsolute(actual) || actual === '..' || actual.startsWith('..' + sep)) {
      throw new Error(`Verification input is outside the workspace: ${file}`);
    }
    const content = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) content.update(chunk);
    hash.update(String(stat.mode)).update('\0').update(content.digest());
  }
  return hash.digest('hex');
}
