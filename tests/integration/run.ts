import { createHash } from 'node:crypto';

export const operations = {
  'fresh-a': ['migrate', 'seed', 'worker', 'read', 'revoke'],
  'fresh-b': ['migrate', 'seed', 'worker', 'read', 'revoke'],
  'recovery-a': ['seed', 'worker', 'read', 'revoke', 'reset'],
  'cleanup-a': ['cleanup'],
  'cleanup-b': ['cleanup'],
  'handoff-a': ['seed', 'worker'],
  'read-a': ['read'],
  'cleanup-handoff-a': ['cleanup'],
} as const;
export type ProtectedCase = keyof typeof operations;
export type Role = 'migrator' | 'worker' | 'reader';
export type Target = {
  id: string;
  kind: 'dedicated-test';
  project: string;
  branch: string;
  endpoint: string;
  host: string;
  database: string;
  pooled: false;
  tls: 'verify-full';
  roles: Record<Role, string>;
  root: string;
  journal: string;
};
export type Request = { name: ProtectedCase; run: string; actor: string; target: Target };
// The external supervisor, not the CLI, attests both aliases and completed prerequisites.
export type Grant = {
  version: 1;
  id: string;
  revision: number;
  expires: number;
  uid: number;
  actor: string;
  run: string;
  name: ProtectedCase;
  operations: string[];
  aliases: { A: Target; B: Target };
  verified: string[];
  isolatedHost: string;
  input: string;
  manifest: { version: 1; digest: string };
  start: string;
  assignmentRevision: number;
  nextAssignmentRevision?: number;
};
export type Run = Request &
  Grant & {
    mode: 'real';
    caseRevision: 1;
    clock: string;
    fingerprint: string;
    grant: string;
    credentials: Partial<Record<Role, string>>;
    credentialRoot: string;
    check: () => void;
  };
export type Job = {
  run: string;
  workspace: string;
  sample: string;
  generation: number;
  actor: string;
  key: string;
  revision: number;
  assignmentRevision: number;
  digest: string;
  fileId: string;
};
export function sha(value: string | Uint8Array) {
  return createHash('sha256').update(value).digest('hex');
}
export function requireCondition(value: unknown): asserts value {
  if (!value) throw Error('storage prerequisite or invariant failed');
}
