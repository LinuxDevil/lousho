import { describe, expect, it } from 'vitest';
import { AcpClientError } from './errors';
import { agentEnv, StderrCapture, validateDefinition } from './supervisor';

const host = {
  env: { PATH: '/usr/bin', HOME: '/home/me', LANG: 'en_US.UTF-8', OPENAI_API_KEY: 'sk-host', LD_PRELOAD: '/evil.so' },
  platform: 'linux',
};

const base = { id: 'fake', command: 'node', args: [], startupTimeoutMs: 1000, requestTimeoutMs: 1000, shutdownTimeoutMs: 1000 };

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof AcpClientError ? error.code : 'other';
  }
  return undefined;
}

describe('agentEnv', () => {
  it('passes only PATH, HOME and the explicit keys', () => {
    expect(agentEnv({ FOO: 'bar' }, host)).toEqual({ PATH: '/usr/bin', HOME: '/home/me', FOO: 'bar' });
  });

  it.each([
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'DYLD_INSERT_LIBRARIES',
    'NODE_OPTIONS',
    'node_options',
    'NODE_PATH',
    'PYTHONPATH',
    'BASH_ENV',
    'JAVA_TOOL_OPTIONS',
    '_JAVA_OPTIONS',
    'PYTHONHOME',
    'RUBYLIB',
    'PERLLIB',
    'BASH_FUNC_ls%%',
  ])(
    'refuses the code-loading key %s',
    (key) => {
      expect(codeOf(() => agentEnv({ [key]: 'x' }, host))).toBe('invalid_definition');
    }
  );

  it('keeps the Windows start-up variables on win32', () => {
    const env = agentEnv(undefined, { env: { Path: 'C:\\bin', SystemRoot: 'C:\\Windows', SECRET: 's' }, platform: 'win32' });
    expect(env).toEqual({ Path: 'C:\\bin', SystemRoot: 'C:\\Windows' });
  });
});

describe('validateDefinition', () => {
  it('accepts a complete definition', () => {
    expect(codeOf(() => validateDefinition(base))).toBeUndefined();
  });

  it.each([
    ['empty id', { ...base, id: '' }],
    ['empty command', { ...base, command: '' }],
    ['non-string args', { ...base, args: [1] as unknown as string[] }],
    ['zero startup timeout', { ...base, startupTimeoutMs: 0 }],
    ['infinite request timeout', { ...base, requestTimeoutMs: Number.POSITIVE_INFINITY }],
    ['negative shutdown timeout', { ...base, shutdownTimeoutMs: -1 }],
    ['non-string env value', { ...base, env: { A: 1 as unknown as string } }],
  ])('refuses %s', (_name, definition) => {
    expect(codeOf(() => validateDefinition(definition))).toBe('invalid_definition');
  });
});

describe('StderrCapture', () => {
  it('redacts secrets in captured lines and in the line callback', () => {
    const lines: string[] = [];
    const capture = new StderrCapture(10_000, (line) => lines.push(line));
    const key = `sk-${'a1'.repeat(20)}`;
    capture.push(`token=${key.slice(0, 10)}`);
    capture.push(`${key.slice(10)}\nnext\n`);
    expect(capture.text()).not.toContain(key);
    expect(capture.text()).toContain('[redacted]');
    expect(lines).toEqual(['token=[redacted]', 'next']);
  });

  it('redacts an unterminated last line', () => {
    const capture = new StderrCapture(10_000);
    capture.push('Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456');
    expect(capture.text()).toBe('Authorization: Bearer [redacted]');
  });

  it('keeps at most the configured size, newest output last', () => {
    const capture = new StderrCapture(100);
    for (let index = 0; index < 50; index += 1) capture.push(`line ${index}\n`);
    capture.push('y'.repeat(10_000));
    capture.push('\nlast\n');
    expect(capture.text().length).toBeLessThanOrEqual(100);
    expect(capture.text().endsWith('last')).toBe(true);
  });

  it('redacts a secret that straddles the overflow boundary of a long line', () => {
    const lines: string[] = [];
    const capture = new StderrCapture(40, (line) => lines.push(line));
    capture.push('aa bb cc dd ee ff gg hh ii jj Authorization: Bearer abcdefgh');
    capture.push('ijklmnopqrstuvwxyz123456\nnext\n');
    const all = `${capture.text()}\n${lines.join('\n')}`;
    expect(all).not.toContain('abcdefgh');
    expect(all).not.toContain('ijklmnop');
    expect(all).toContain('Bearer [redacted]');
    expect(capture.text().endsWith('next')).toBe(true);
  });

  it('redacts a three-token AWS secret split at the overflow boundary', () => {
    const lines: string[] = [];
    const capture = new StderrCapture(100, (line) => lines.push(line));
    capture.push(`${'x'.repeat(40)} aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY nex`);
    capture.push('t\n');
    const all = `${capture.text()}\n${lines.join('\n')}`;
    expect(all).not.toContain('wJalrXUtnFEMI');
  });

  it('drops an overlong token whose tail arrives after the overflow boundary', () => {
    const lines: string[] = [];
    const capture = new StderrCapture(40, (line) => lines.push(line));
    capture.push(`x /sk-${'a1'.repeat(30)}`);
    capture.push('b2b2b2b2b2 ok\n');
    const all = `${capture.text()}\n${lines.join('\n')}`;
    expect(all).not.toContain('a1a1');
    expect(all).not.toContain('b2b2');
    expect(all).toContain('ok');
  });

  it('survives a throwing line callback', () => {
    const capture = new StderrCapture(100, () => {
      throw new Error('boom');
    });
    capture.push('a\n');
    expect(capture.text()).toBe('a');
  });
});
