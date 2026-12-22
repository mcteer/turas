export const dependencies = {
  BASE01: [],
  BASE02: ['BASE01'],
  BASE03: ['BASE01'],
  BASE04: ['BASE02'],
  BASE05: ['BASE03', 'BASE04'],
} as const;
export type Work = keyof typeof dependencies;
export const ids = Object.keys(dependencies) as Work[];
const moves = {
  pending: ['active', 'blocked'],
  active: ['review', 'blocked'],
  review: ['verified', 'active', 'blocked'],
  verified: ['active', 'blocked'],
  blocked: ['active'],
} as const;
type State = keyof typeof moves;
export type Row = {
  version: 1;
  id: Work;
  owner: string;
  files: string[];
  needs: readonly Work[];
  status: State;
  revision: string;
  evidence: string[];
  blocker: string;
  next: string;
};
export function initial(): Row[] {
  const next = [
    'Review source manifest and preservation',
    'Prove clean startup and safe setting refusal',
    'Review WebKit pairs, layouts and PDF',
    'Obtain owner grants for fresh A and B, recovery, cleanup and hosted reviews',
    'Repeat independently with scoped read, denial and cleanup',
  ];
  return ids.map((id, i) => ({
    version: 1,
    id,
    owner: ['maintainer', 'application', 'design', 'operator', 'reviewer'][i],
    files: [],
    needs: [...dependencies[id]],
    status: 'pending',
    revision: 'no-commit',
    evidence: [],
    blocker: '',
    next: next[i],
  }));
}
export const evidenceId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const revisionPattern = /^(?:no-commit|[a-f0-9]{40}|[a-f0-9]{64})$/;
export function relativePath(path: string) {
  return (
    typeof path === 'string' &&
    path
      .split('/')
      .every((part) => part.trim() && part !== '.' && part !== '..' && !/[\\:\p{Cc}]/u.test(part))
  );
}
export function validateRows(rows: Row[]) {
  const claims = new Set<string>(),
    links = new Set<string>();
  if (
    !Array.isArray(rows) ||
    rows.length !== ids.length ||
    new Set(rows.map((r) => r.id)).size !== ids.length
  )
    throw Error('missing or duplicate work');
  for (const r of rows) {
    if (
      !ids.includes(r.id) ||
      r.version !== 1 ||
      typeof r.status !== 'string' ||
      !Object.hasOwn(moves, r.status) ||
      typeof r.owner !== 'string' ||
      !/^[-a-zA-Z0-9_.]{1,64}$/.test(r.owner) ||
      typeof r.revision !== 'string' ||
      !revisionPattern.test(r.revision) ||
      typeof r.next !== 'string' ||
      !r.next.trim() ||
      typeof r.blocker !== 'string' ||
      !Array.isArray(r.files) ||
      !Array.isArray(r.evidence) ||
      JSON.stringify(r.needs) !== JSON.stringify(dependencies[r.id])
    )
      throw Error('invalid work row');
    if (r.status === 'blocked' ? !r.blocker.trim() : r.blocker !== '')
      throw Error('blocker and release condition required');
    if (r.status === 'verified' && !r.evidence.length) throw Error('proof required');
    if (
      r.status !== 'pending' &&
      r.status !== 'blocked' &&
      r.needs.some(
        (dep) =>
          !rows.some((p) => p.id === dep && p.status === 'verified' && p.revision === r.revision),
      )
    )
      throw Error('stale prerequisite');
    for (const id of r.evidence) {
      if (typeof id !== 'string' || !evidenceId.test(id) || links.has(id))
        throw Error('invalid evidence link');
      links.add(id);
    }
    for (const path of r.files) {
      if (!relativePath(path) || claims.has(path)) throw Error('conflicting asset claim');
      claims.add(path);
    }
  }
}
export function transition(rows: Row[], id: Work, status: State, blocker = '') {
  const copy = structuredClone(rows);
  const row = copy.find((r) => r.id === id);
  if (!row || !(moves[row.status] as readonly State[]).includes(status))
    throw Error('invalid transition');
  if (
    status !== 'blocked' &&
    row.needs.some((dep) => !copy.some((r) => r.id === dep && r.status === 'verified'))
  )
    throw Error('missing prerequisite');
  row.status = status;
  row.blocker = blocker;
  if (status === 'active' || status === 'blocked') row.evidence = [];
  // Invalidate current links in dependency order, never the append-only observations.
  for (const key of ids) {
    const item = copy.find((r) => r.id === key);
    if (!item || item.status === 'pending' || item.status === 'blocked') continue;
    const unmet = item.needs.find(
      (dep) =>
        !copy.some((r) => r.id === dep && r.status === 'verified' && r.revision === item.revision),
    );
    if (unmet) {
      item.status = 'blocked';
      item.blocker = `Reverify ${unmet}`;
      item.evidence = [];
    }
  }
  validateRows(copy);
  rows.splice(0, rows.length, ...copy);
}
