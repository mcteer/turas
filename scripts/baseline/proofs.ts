import { isDeepStrictEqual } from 'node:util';
import { fingerprint } from './evidence.ts';

// Review these pins independently when changing the SQL or canonical seed. Equal wrong inputs are not proof.
export const reviewedInputs = {
  migration: '2ba644a4e29a716510c6de584a3954ffb231abe13d77d1ccd9f9d9d9fdb76655',
  seed: '0d07645110eaabc9055e828869b4b27944ef96fee646f33655dcc73b17985422',
} as const;

export type Manifest = { version: number; digest: string };
export type Start = {
  id: string;
  run: string;
  target: string;
  manifest: Manifest;
  empty: boolean;
  roles: boolean;
  postgres: number;
  extension: string;
  migration: string;
  seed: string;
  vector: number[];
  workerProcess: boolean;
  receipt: string;
  count: number;
  result: string;
  bytes: string;
  length: number;
  allowed: string[];
  denials: { scenario: string; response: string }[];
};
type Cleanup = {
  case: string;
  id: string;
  start: string;
  manifest: Manifest;
  run: string;
  target: string;
  verified: boolean;
  controls: boolean;
  remaining: number;
};
const label = (s: string) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const denied = ['absent', 'cross-workspace', 'delayed', 'revoked', 'unassigned'].map(
  (scenario) => ({ scenario, response: 'unavailable' }),
);

/** Compare independently collected results, not the provider's opaque identifiers or timings. */
export function compareStarts(a: Start, b: Start, manifest: Manifest) {
  if (manifest.version !== 1 || !fingerprint(manifest.digest))
    throw Error('invalid storage manifest');
  for (const x of [a, b]) {
    if (
      ![x.id, x.run, x.receipt].every(label) ||
      !fingerprint(x.target) ||
      x.migration !== reviewedInputs.migration ||
      x.seed !== reviewedInputs.seed ||
      !isDeepStrictEqual(x.manifest, manifest) ||
      x.empty !== true ||
      x.roles !== true ||
      x.postgres !== 18 ||
      x.extension !== '0.8.7' ||
      !isDeepStrictEqual(x.vector, [1, 2, 3]) ||
      x.workerProcess !== true ||
      x.count !== 1 ||
      x.result !== 'processed' ||
      x.bytes !== 'ALDER' ||
      x.length !== 5 ||
      !isDeepStrictEqual(x.allowed.toSorted(), ['Admin', 'Partner', 'User']) ||
      !isDeepStrictEqual(
        x.denials.toSorted((l, r) => (l.scenario < r.scenario ? -1 : 1)),
        denied,
      )
    )
      throw Error('incomplete or incorrect fresh result');
  }
  if (
    a.id === b.id ||
    a.run === b.run ||
    a.target === b.target ||
    a.receipt === b.receipt ||
    a.migration !== b.migration ||
    a.seed !== b.seed
  )
    throw Error('fresh proof identity or input mismatch');
  return { a, b, manifest };
}

/** Cleanup is an independent observation; an initial migration alone cannot finalize either proof. */
export function finalize(pair: ReturnType<typeof compareStarts>, cleanup: Cleanup[]) {
  const { a, b } = compareStarts(pair.a, pair.b, pair.manifest);
  const starts = [a, b];
  if (cleanup.length !== 2 || new Set([...starts, ...cleanup].map((x) => x.id)).size !== 4)
    throw Error('distinct cleanup evidence required');
  for (const start of starts) {
    const end = cleanup.find((x) => x.start === start.id);
    if (
      !end ||
      end.case !== (start === a ? 'cleanup-a' : 'cleanup-b') ||
      !label(end.id) ||
      !isDeepStrictEqual(end.manifest, start.manifest) ||
      end.run !== start.run ||
      end.target !== start.target ||
      end.verified !== true ||
      end.controls !== true ||
      end.remaining !== 0
    )
      throw Error('cleanup pending');
  }
}
