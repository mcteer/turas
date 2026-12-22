export type SyntheticCase = Readonly<{
  id: string;
  revision: number;
  clock: string;
  actor: { readonly id: string; readonly role: 'Admin' | 'User' | 'Partner' };
  workspace: string;
  assignment: { readonly workspace: string; readonly revision: number } | null;
  sample: string;
  generation: number;
  bytes: Uint8Array;
  digest: string;
  action: 'process' | 'read';
  expected: 'processed' | 'unavailable';
  failurePoint?: 'before-commit' | 'after-commit';
}>;

// The approved isolation oracle, not a recorded worker response or a storage grant.
export const syntheticCase = {
  id: 'assigned-partner',
  revision: 1,
  clock: '2026-12-21T12:00:00Z',
  actor: { id: 'partner-1', role: 'Partner' },
  workspace: 'W1',
  assignment: { workspace: 'W1', revision: 1 },
  sample: 'sample-1',
  generation: 1,
  get bytes() {
    return Buffer.from('ALDER', 'ascii');
  },
  digest: '8384450a0bcbc0ad2edb2611ef85f906ca78fcf0a821cd607464606986809222',
  action: 'process',
  expected: 'processed',
} as const satisfies SyntheticCase;
