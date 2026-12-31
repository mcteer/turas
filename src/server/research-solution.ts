import { shape, validateEnvelope } from './data-policy.ts';
import { handle } from './research-contract.ts';

type Focus = Readonly<{ turn: string; scope: string; version: string }>;
type Prior = Readonly<{ issue: string; version: string }>;
type Finding = Focus &
  Prior & { revision: string; status: 'affected' | 'mitigated' | 'fixed' | 'disputed' | 'unknown' };
type Sources = {
  current: (revision?: string) => boolean;
  previous: () => Promise<readonly Prior[]>;
  discover: (emit: (row: unknown) => Promise<void>) => Promise<boolean>;
  record: (item: Finding) => Promise<boolean>;
};
const version = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/.test(v);

/** Start fresh discovery even on a prior hit. The caller owns cancellation,
 * the deadline and an idempotent write keyed by the original turn. */
export async function solutionCoverage(focus: Focus, sources: Sources) {
  if (!handle(focus.turn) || !handle(focus.scope) || !version(focus.version) || !sources.current())
    return null;
  const unresolved = new Set<string>();
  const statuses = new Map<string, string>();
  const issues = new Set<string>(),
    revisions = new Set<string>();
  const writes: Promise<void>[] = [];
  let gap = false,
    closed = false;
  const submit = async (row: unknown) => {
    if (
      !validateEnvelope(row) ||
      !shape(row, ['turn', 'scope', 'version', 'issue', 'status', 'revision']) ||
      row.turn !== focus.turn ||
      row.scope !== focus.scope ||
      row.version !== focus.version ||
      !handle(row.issue) ||
      !handle(row.revision) ||
      typeof row.status !== 'string' ||
      !['affected', 'mitigated', 'fixed', 'disputed', 'unknown'].includes(row.status) ||
      !sources.current(row.revision)
    ) {
      gap = true;
      return;
    }
    const finding = Object.freeze({ ...row }) as Finding;
    if (!(await sources.record(finding))) {
      gap = true;
      return;
    }
    revisions.add(finding.revision);
    if (finding.status === 'unknown' || finding.status === 'disputed') gap = true;
    if (
      (statuses.has(finding.issue) && statuses.get(finding.issue) !== finding.status) ||
      finding.status === 'unknown' ||
      finding.status === 'disputed'
    ) {
      unresolved.add(finding.issue);
      issues.delete(finding.issue);
    } else if (!unresolved.has(finding.issue)) issues.add(finding.issue);
    statuses.set(finding.issue, finding.status);
  };
  const emit = (row: unknown) => {
    if (closed || writes.length >= 100) {
      gap = true;
      return Promise.resolve();
    }
    const write = submit(row).catch(() => {
      gap = true;
    });
    writes.push(write);
    return write;
  };
  const [prior, fresh] = await Promise.allSettled([
    Promise.resolve().then(() => sources.previous()),
    Promise.resolve().then(() => sources.discover(emit)),
  ]);
  closed = true;
  await Promise.all(writes);
  if (!sources.current() || ![...revisions].every((key) => sources.current(key))) return null;

  if (prior.status === 'fulfilled' && validateEnvelope(prior.value) && Array.isArray(prior.value)) {
    for (const item of prior.value) {
      if (!shape(item, ['issue', 'version']) || !handle(item.issue) || !version(item.version))
        return null;
      if (item.version !== focus.version || !issues.has(item.issue)) unresolved.add(item.issue);
    }
  } else gap = true;
  return {
    complete: !gap && fresh.status === 'fulfilled' && fresh.value === true && !unresolved.size,
    issues: [...issues],
    unresolved: [...unresolved],
  };
}

const sections = [
  'Recommendation',
  'Current state and target',
  'What the customer gains',
  'Compatibility and known issues',
  'Recommended path',
  'Rollout and recovery',
  'Acceptance and adoption',
  'Evidence and open decisions',
] as const;
/** Validate each documented edge against its exact endpoints before rendering. */
export function upgradePath(
  raw: unknown,
  permitted: (key: string, from: string, to: string) => boolean,
) {
  if (
    !validateEnvelope(raw) ||
    !shape(raw, ['start', 'requested', 'recommended', 'owner', 'restore', 'hops']) ||
    !version(raw.start) ||
    !version(raw.requested) ||
    !version(raw.recommended) ||
    !handle(raw.owner) ||
    !handle(raw.restore) ||
    !Array.isArray(raw.hops) ||
    !raw.hops.length ||
    !permitted(raw.restore, raw.recommended, raw.start)
  )
    return null;
  const references: [string, string, string][] = [[raw.restore, raw.recommended, raw.start]];
  const visited = new Set([raw.start]);
  let cursor = raw.start;
  for (const hop of raw.hops) {
    if (
      !shape(hop, ['from', 'to', 'proof']) ||
      hop.from !== cursor ||
      !version(hop.to) ||
      visited.has(hop.to) ||
      !handle(hop.proof) ||
      !permitted(hop.proof, cursor, hop.to)
    )
      return null;
    references.push([hop.proof, cursor, hop.to]);
    cursor = hop.to;
    visited.add(cursor);
  }
  return cursor === raw.recommended && references.every((ref) => permitted(...ref))
    ? { sections, versions: [...visited] }
    : null;
}
