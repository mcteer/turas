import { type SyntheticCase, syntheticCase } from '../contract/cases.ts';
import { type Job, sha } from './run.ts';

export const samples: readonly (SyntheticCase & { workspaceName: string })[] = [
  { ...syntheticCase, workspaceName: 'Same workspace' },
  {
    workspaceName: 'Same workspace',
    ...syntheticCase,
    id: 'other-workspace',
    workspace: 'W2',
    actor: { id: 'user-2', role: 'User' },
    assignment: { workspace: 'W2', revision: 1 },
    bytes: Buffer.from('BIRCH', 'ascii'),
    digest: '5c2b9cf47ea9ea7a6abebbda0b417c4f9bbb67655e3abb8b5642f4ece898cc6b',
  },
];
export const assignments = [
  ['W1', 'partner-1', 'Partner'],
  ['W1', 'user-1', 'User'],
  ['W1', 'admin-1', 'Admin'],
  ['W1', 'delayed-partner', 'Partner'],
  ['W2', 'user-2', 'User'],
] as const;
export const seedDigest = sha(JSON.stringify({ samples, assignments }));
export function jobFor(
  run: string,
  fileId: string,
  generation = 1,
  assignmentRevision = 1,
  key = 'primary',
  fixture = samples[0],
): Job {
  const { workspace, sample, actor, revision, digest } = fixture;
  return {
    run,
    workspace,
    sample,
    generation,
    actor: actor.id,
    key,
    revision,
    digest,
    assignmentRevision,
    fileId,
  };
}
