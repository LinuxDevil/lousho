import type { PermissionOption } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { permissionOutcome } from './permission';

const options: PermissionOption[] = [
  { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  { optionId: 'never', name: 'Never', kind: 'reject_always' },
];

const allowOnly: PermissionOption[] = [{ optionId: 'yes', name: 'Allow once', kind: 'allow_once' }];

describe('permissionOutcome', () => {
  it('selects an offered option id', () => {
    expect(permissionOutcome(options, { optionId: 'always' })).toEqual({ outcome: 'selected', optionId: 'always' });
  });

  it('selects the first option of a requested kind', () => {
    expect(permissionOutcome(options, { kind: 'reject_always' })).toEqual({ outcome: 'selected', optionId: 'never' });
  });

  it('passes a cancelled decision through', () => {
    expect(permissionOutcome(options, { outcome: 'cancelled' })).toEqual({ outcome: 'cancelled' });
  });

  it.each([
    ['no decision', undefined],
    ['an option id that was not offered', { optionId: 'bogus' }],
    ['a kind that was not offered', { kind: 'allow_always' as const }],
  ])('rejects on %s and never allows', (_name, decision) => {
    const only = [options[0]!, options[2]!];
    expect(permissionOutcome(only, decision)).toEqual({ outcome: 'selected', optionId: 'no' });
  });

  it('falls back to reject_always when reject_once is not offered', () => {
    expect(permissionOutcome([options[0]!, options[3]!], undefined)).toEqual({ outcome: 'selected', optionId: 'never' });
  });

  it('cancels when no reject option is offered', () => {
    expect(permissionOutcome(allowOnly, undefined)).toEqual({ outcome: 'cancelled' });
    expect(permissionOutcome(allowOnly, { kind: 'reject_once' })).toEqual({ outcome: 'cancelled' });
  });

  it('ignores malformed decisions', () => {
    expect(permissionOutcome(options, { optionId: 42 } as unknown as { optionId: string })).toEqual({ outcome: 'selected', optionId: 'no' });
  });

  it('cancels when option ids repeat, whatever the decision', () => {
    const twins: PermissionOption[] = [
      { optionId: 'go', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'go', name: 'Reject', kind: 'reject_once' },
    ];
    expect(permissionOutcome(twins, undefined)).toEqual({ outcome: 'cancelled' });
    expect(permissionOutcome(twins, { kind: 'reject_once' })).toEqual({ outcome: 'cancelled' });
  });
});
