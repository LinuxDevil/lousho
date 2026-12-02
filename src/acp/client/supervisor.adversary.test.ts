import { describe, expect, it } from 'vitest';
import { AcpClientError } from './errors';
import { agentEnv, StderrCapture, validateDefinition, type AcpAgentDefinition } from './supervisor';

const KEY = `sk-ant-api03-${'A1'.repeat(20)}`;

function base(overrides: Partial<AcpAgentDefinition> = {}): AcpAgentDefinition {
  return { id: 'a', command: 'node', args: [], startupTimeoutMs: 1, requestTimeoutMs: 1, shutdownTimeoutMs: 1, ...overrides };
}

function leaked(text: string): boolean {
  return text.includes(KEY.slice(13, 33)) || text.includes(KEY.slice(-20));
}

describe('adversary: stderr capture', () => {
  it('a secret pushed one character at a time on one line is redacted', () => {
    const lines: string[] = [];
    const capture = new StderrCapture(1_000, (line) => lines.push(line));
    for (const char of `token ${KEY} end\n`) capture.push(char);
    expect(leaked(capture.text())).toBe(false);
    expect(leaked(lines.join('\n'))).toBe(false);
  });

  it('a secret in an unterminated trailing line is redacted by text()', () => {
    const capture = new StderrCapture(1_000);
    capture.push(`token ${KEY.slice(0, 20)}`);
    capture.push(KEY.slice(20));
    expect(leaked(capture.text())).toBe(false);
  });

  it.fails('FINDING: a secret straddling the maxStderrChars flush of a newline-free line leaks in two unredacted halves', () => {
    const lines: string[] = [];
    const capture = new StderrCapture(100, (line) => lines.push(line));
    capture.push(`${'x'.repeat(95)}${KEY.slice(0, 17)}`);
    capture.push(`${KEY.slice(17)}\n`);
    expect(leaked(lines.join('\n'))).toBe(false);
    expect(leaked(capture.text())).toBe(false);
  });

  it('LIMIT: a secret split by a newline is not recognised (line-based scrubbing)', () => {
    const capture = new StderrCapture(1_000);
    capture.push(`${KEY.slice(0, 13)}\n${KEY.slice(13)}\n`);
    expect(capture.text()).toContain(KEY.slice(13));
  });

  it('text() never exceeds maxChars under a newline flood', () => {
    const capture = new StderrCapture(256);
    for (let index = 0; index < 10_000; index += 1) capture.push('\n');
    capture.push('y'.repeat(100_000));
    expect(capture.text().length).toBeLessThanOrEqual(256);
  });

  it('a throwing onStderr callback does not break capture', () => {
    const capture = new StderrCapture(256, () => {
      throw new Error('host logger down');
    });
    capture.push('a\nb\n');
    expect(capture.text()).toBe('a\nb');
  });
});

describe('adversary: agent env', () => {
  it('on a win32 host only the allowlisted names are inherited, whatever their case', () => {
    const env = agentEnv(
      { EXTRA: '1' },
      {
        platform: 'win32',
        env: { Path: 'C:\\bin', systemroot: 'C:\\Windows', ANTHROPIC_API_KEY: 'sk-host', Anthropic_Api_Key: 'sk-host2', AWS_SECRET_ACCESS_KEY: 'x', USERPROFILE: 'C:\\u', HOME: 'C:\\u' },
      }
    );
    expect(Object.keys(env).sort()).toEqual(['EXTRA', 'HOME', 'Path', 'USERPROFILE', 'systemroot']);
  });

  it('on a posix host case variants of PATH and HOME are not inherited, and nothing else is', () => {
    const env = agentEnv(undefined, { platform: 'darwin', env: { PATH: '/bin', path: '/evil', Home: '/evil', HOME: '/h', GITHUB_TOKEN: 'ghp_x', LC_ALL: 'C', LANG: 'en' } });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h' });
  });

  it('definition env with a non-string value is refused', () => {
    expect(() => validateDefinition(base({ env: { A: 1 as unknown as string } }))).toThrow(AcpClientError);
  });

  it.fails('FINDING: env keys containing "=" or NUL pass validation', () => {
    for (const key of ['NODE_OPTIONS=--require', 'PATH=/evil:', 'A\u0000B']) {
      expect(() => validateDefinition(base({ env: { [key]: 'x' } }))).toThrow(AcpClientError);
    }
  });

  it('non-finite and non-positive deadlines are refused', () => {
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5' as unknown as number]) {
      expect(() => validateDefinition(base({ shutdownTimeoutMs: value }))).toThrow(AcpClientError);
    }
  });
});
