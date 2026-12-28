import { createHash } from 'node:crypto';
import { observation } from '../../../scripts/baseline/evidence.ts';
import { initial, type Work } from '../../../scripts/baseline/ledger.ts';
import type { Bundle, Detached } from '../baseline.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** Synthetic evidence only. Never use this issuer in the protected reader. */
export function baselineFixture(decision: NonNullable<Bundle['decision']>): {
  bundle: Bundle;
  detached: Detached;
} {
  const { candidate, attempt, reference, revision, input } = decision;
  const storageManifest = { version: 1, digest: hash('synthetic storage closure') };
  const bundle: Bundle = {
    version: 2,
    decision: structuredClone(decision),
    revision,
    input,
    author: 'author',
    second: 'second',
    reviewer: 'independent',
    rows: initial(),
    observations: [],
  };
  function add(work: Work, who: string, commands: string[], environment = 'local') {
    const row = bundle.rows.find((r) => r.id === work);
    if (!row) throw Error('unknown synthetic work');
    row.status = 'verified';
    row.revision = revision;
    for (const command of commands) {
      const drill = command === 'deliberate-failure';
      const o = observation(work, command, drill ? 'fail' : 'pass');
      o.timestamp = new Date(1700000000000 + bundle.observations.length * 1000).toISOString();
      o.input = drill ? hash(`broken:${input}`) : input;
      o.revision = revision;
      o.contributor = who;
      o.environment = environment;
      o.run = `run-${who}`;
      o.artifacts = [command === 'ci:gate' ? reference : hash(command)];
      if (drill) o.observed = 'assertion-failed';
      if (command === 'test:gate') o.corrects = row.evidence.at(-1) ?? '';
      if (command === 'prompt-diff') o.observed = 'unchanged';
      if (command === 'read-a') o.observed = 'processed:5:ALDER';
      if (command === 'read-control') o.observed = 'unavailable';
      if (environment === 'integration') {
        const target = command.endsWith('-b') ? 'b' : 'a';
        o.storage = work === 'BASE04' ? `fresh-${target}` : 'handoff';
        o.artifacts = [
          storageManifest.digest,
          hash(target),
          hash(`grant-${command}`),
          hash(`proof-${command}`),
        ];
      }
      row.evidence.push(o.id);
      bundle.observations.push(o);
    }
  }
  const startup = ['install', 'lint', 'typecheck', 'test', 'build', 'smoke', 'worker', 'settings'];
  const references = ['references', 'layouts', 'pdf'];
  const checks = ['security', 'check', 'denials', 'deliberate-failure', 'test:gate'];
  add('BASE01', bundle.author, ['inventory', 'preservation']);
  add('BASE02', bundle.author, startup);
  add('BASE03', bundle.author, references);
  add('BASE03', bundle.reviewer, ['review']);
  add('BASE04', bundle.author, checks);
  add('BASE04', 'ci-runner', ['ci:gate', 'deepsec', 'prompt-diff', 'hosted'], 'CI');
  add(
    'BASE04',
    'operator',
    ['fresh-a', 'fresh-b', 'recovery-a', 'cleanup-a', 'cleanup-b'],
    'integration',
  );
  add('BASE05', bundle.second, ['inventory', ...startup, ...references, ...checks]);
  add('BASE05', 'operator', ['handoff-a'], 'integration');
  add('BASE05', bundle.second, ['read-a', 'read-control'], 'integration');
  add('BASE05', 'operator', ['cleanup-handoff-a'], 'integration');
  add('BASE05', bundle.reviewer, ['independent-review']);
  return {
    bundle,
    detached: {
      version: 2,
      approvedDigest: hash(JSON.stringify(bundle)),
      validUntil: Date.now() + 60000,
      storageManifest,
      candidate,
      attempt,
      reference,
    },
  };
}
