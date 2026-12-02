import { describe, it, expect } from 'vitest';
import { CODE_LOADING_ENV, commandEnv, refusedEnvName } from './commandEnv';

/** A fake host: shell essentials plus planted fake secrets (never real ones). */
const POSIX_HOST = {
  platform: 'linux',
  env: {
    PATH: '/usr/bin',
    HOME: '/home/me',
    TMPDIR: '/tmp',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TERM: 'xterm',
    CI: '1',
    FAKE_SECRET_FOR_TEST: 'fake-secret-value',
    OPENAI_API_KEY: 'fake-openai-key-for-test',
    UNSET: undefined,
  },
};

const WINDOWS_HOST = {
  platform: 'win32',
  env: {
    Path: 'C:\\Windows',
    USERPROFILE: 'C:\\Users\\me',
    TEMP: 'C:\\Temp',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    PATHEXT: '.COM;.EXE',
    windir: 'C:\\Windows',
    ci: '1',
    FAKE_SECRET_FOR_TEST: 'fake-secret-value',
    ANTHROPIC_API_KEY: 'fake-anthropic-key-for-test',
  },
};

describe('commandEnv', () => {

  it('passes the Windows base by default, matching names case-insensitively', () => {
    expect(commandEnv({}, { host: WINDOWS_HOST })).toEqual({
      Path: 'C:\\Windows',
      USERPROFILE: 'C:\\Users\\me',
      TEMP: 'C:\\Temp',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\system32\\cmd.exe',
      PATHEXT: '.COM;.EXE',
      windir: 'C:\\Windows',
    });
    expect(commandEnv({ inheritEnv: ['CI'] }, { host: WINDOWS_HOST }).ci).toBe('1');
    expect(commandEnv({ inheritEnv: ['ci'] }, { host: POSIX_HOST }).CI).toBeUndefined();
  });
});

describe('CODE_LOADING_ENV', () => {
  it.each([
    'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
    'NODE_OPTIONS',
    'node_options',
    'NODE_PATH',
    'PYTHONPATH',
    'PYTHONSTARTUP',
    'PYTHONHOME',
    'PERL5OPT',
    'PERL5LIB',
    'PERLLIB',
    'RUBYOPT',
    'RUBYLIB',
    'JAVA_TOOL_OPTIONS',
    '_JAVA_OPTIONS',
    'BASH_ENV',
    'ENV',
    'BASH_FUNC_ls%%',
    'BASH_FUNC_x()',
  ])('matches the code-loading name %s', (name) => {
    expect(CODE_LOADING_ENV.test(name)).toBe(true);
  });

  it.each(['PATH', 'HOME', 'JAVA_HOME', 'PYTHONUNBUFFERED', 'MY_ENV', 'ENVIRONMENT', 'RUBY_VERSION'])('leaves the ordinary name %s alone', (name) => {
    expect(CODE_LOADING_ENV.test(name)).toBe(false);
  });
});

describe('refusedEnvName', () => {
  it.each(['NODE_OPTIONS=--require', 'PATH=/evil:', 'A\u0000B', '=', '', '1A', 'A B', 'A-B', 'GCONV_PATH', 'GLIBC_TUNABLES', 'NODE_EXTRA_CA_CERTS', 'GIT_SSH_COMMAND'])('refuses %j', (name) => {
    expect(refusedEnvName(name)).toBe(true);
  });

  it.each(['FOO', '_X', 'acme_token2'])('accepts %s', (name) => {
    expect(refusedEnvName(name)).toBe(false);
  });
});
