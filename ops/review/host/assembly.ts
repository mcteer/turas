import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fingerprint, type Observation, validate } from '../../../scripts/baseline/evidence.ts';
import { initial } from '../../../scripts/baseline/ledger.ts';
import { type Bundle, required, verify } from '../../../scripts/baseline/verify.ts';
import { candidateId } from '../records.ts';
import { attemptId } from '../release.ts';
import { collectHostedEvidence } from './operator.ts';
import { publishPrivate, readPrivate } from './store.ts';

type Pins = { revision: string; input: string; storage: string; reviewer: string };

/** Read the independently retained local inputs, never a prior hosted package. */
export function localEvidence(root: string, pins: Pins) {
  const { revision, input, storage, reviewer } = pins;
  assert.ok(fingerprint(input) && fingerprint(storage) && /^[a-f0-9]{40}$/.test(revision));
  assert.ok(!['author', 'second', 'operator', 'ci-runner'].includes(reviewer));
  const load = (file: string) => JSON.parse(readPrivate(join(root, `${file}.json`)));
  assert.deepEqual(load('storage-manifest'), {
    version: 1,
    revision,
    input,
    platform: 'linux',
    arch: 'arm64',
    digest: storage,
  });
  const seen = new Set<string>();
  const rows: Observation[] = [];
  for (const [suffix, owners] of [
    ['wa', ['author', 'operator']],
    ['wb', ['second']],
    ['we', [reviewer]],
  ] as const) {
    const part = load(`observations-${suffix}`);
    assert.ok(Array.isArray(part));
    for (const row of part) {
      validate(row);
      assert.ok(
        owners.some((name) => name === row.contributor) &&
          ['local', 'integration'].includes(row.environment),
      );
      assert.equal(row.revision, revision);
      assert.equal(row.mode, 'real');
      if (row.command === 'deliberate-failure')
        assert.ok(fingerprint(row.input) && row.input !== input);
      else assert.equal(row.input, input);
      if (row.environment === 'integration') assert.equal(row.artifacts[0], storage);
      assert.ok(!seen.has(row.id));
      seen.add(row.id);
      rows.push(row);
    }
  }
  const hosted = new Set(['ci:gate', 'deepsec', 'prompt-diff', 'hosted']);
  for (const { id } of initial())
    assert.deepEqual(
      rows
        .filter((o) => o.work === id)
        .map((o) => o.command)
        .sort(),
      required[id].filter((cmd) => !hosted.has(cmd)).sort(),
    );
  return rows;
}

/** Stage for independent review only. No approval, publication or replay of external JSON. */
export async function stageBaseline(
  host: Parameters<typeof collectHostedEvidence>[0],
  root: string,
  expected: Pins,
  attestation: { reference: string; expires: number },
) {
  try {
    const { reference, expires } = attestation;
    assert.ok(fingerprint(reference) && Number.isSafeInteger(expires));
    const pins = structuredClone(expected);
    const local = localEvidence(root, pins);
    const { approved, generation } = structuredClone({
      approved: host.approved,
      generation: host.generation,
    });
    const candidate = candidateId({ ...approved.candidate, generation });
    const attempt = attemptId(approved);
    const unchanged = host.records.fence();
    const result = await collectHostedEvidence({ ...host, approved, generation });
    if (!result) return null;
    const { observations: ci } = result;
    const aggregate = { ...result.aggregate, expires: Math.min(expires, result.aggregate.expires) };
    const { decision } = aggregate;
    assert.equal(decision.candidate, candidate);
    assert.equal(decision.attempt, attempt);
    assert.equal(decision.revision, pins.revision);
    assert.equal(decision.input, pins.input);
    assert.deepEqual(localEvidence(root, pins), local);
    const observations = [...local, ...ci];
    const rows = initial();
    for (const row of rows) {
      row.revision = pins.revision;
      row.status = 'verified';
      row.evidence = observations.filter((o) => o.work === row.id).map((o) => o.id);
    }
    const bundle: Bundle = {
      version: 2,
      decision,
      rows,
      observations,
      author: 'author',
      second: 'second',
      reviewer: pins.reviewer,
      revision: pins.revision,
      input: pins.input,
    };
    // Consistency check only. A digest of our own bytes is not reviewer authority.
    const digest = createHash('sha256').update(JSON.stringify(bundle)).digest('hex');
    const policy = ci.find((o) => o.command === 'policy-approval');
    assert.deepEqual(
      verify(
        bundle,
        digest,
        { version: 1, digest: pins.storage },
        {
          version: 2,
          candidate,
          attempt,
          reference: decision.reference,
          ...(policy ? { policyApproval: policy.artifacts[0] } : {}),
        },
      ),
      [],
    );
    const path = join(root, `review-${candidate}-${attempt}-${reference}.json`);
    const bytes = JSON.stringify({ attestation: reference, aggregate, bundle });
    assert.ok(host.provider.now() < aggregate.expires && unchanged());
    publishPrivate(path, bytes);
    return { path, digest };
  } catch {
    return null;
  }
}
