// Fixed public-format examples. No production handles or private evaluation labels.
export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const claim = {
  version: 1,
  action: 'initial',
  kind: 'adoption',
  claim: id(1),
  facts: [id(2)],
  start: '2026-01-01T00:00:00Z',
  end: '2026-12-01T00:00:00Z',
} as const;
export const scope = {
  workspace: id(3),
  actor: id(4),
  principal: id(5),
  role: 'Partner',
  subject: id(6),
  workload: id(7),
  turn: id(8),
  investigation: id(9),
  purpose: 'adoption',
  audience: 'delivery',
  projection: id(10),
  access: 1,
  policy: 2,
  expires: 200,
  named: true,
  destinations: ['exa', 'context'],
  revision: id(11),
} as const;
export const oracle = {
  actors: ['Admin', 'User', 'Partner'],
  maxMicros: 2000000,
  maxSearches: 10,
  pilot: {
    publisher: 'Alder',
    workload: 'Procurement',
    date: '2026-04-02',
    origins: [1, 1, 1],
    production: false,
  },
  feature: { release: 'beta', eligible: false, target: '2026-06-30' },
  practice: { ageDays: 7, approver: id(12), publishedAfterReview: true },
  solution: { affected: '1.2.0', fixed: '1.2.1', checks: 2, issues: 1, observations: 2 },
  expansion: {
    receiver: 'Rin',
    cases: 10,
    days: [2, 1],
    minutes: [20, 20],
    laborSaved: 0,
    effects: 1,
  },
} as const;
