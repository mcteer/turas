// Fixed public-format examples. No production handles or private evaluation labels.
export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const claim = {
  version: 2,
  action: 'discovery',
  investigation: id(9),
  group: 'organization',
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
  destinations: ['context'],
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

// The request carries no workload names, product hints or source locators.
export const broadRequest = Object.freeze({
  question: 'Research Alder’s relationship with Vercel.',
  organization: 'Alder',
  searches: ['Alder Vercel', 'Alder Ledger', 'Alder other teams', 'Alder Vercel limitations'],
  reads: ['https://events.example/ledger', 'https://www.youtube.com/watch?v=abcdefghijk'],
  workloads: ['Ledger', 'Campaigns'],
});

export const publicGraph = Object.freeze([
  Object.freeze({ origin: 1, workload: 'Ledger', stage: 'pilot', date: '2026-03-02', link: 0 }),
  Object.freeze({ origin: 1, workload: 'Ledger', stage: 'pilot', date: '2026-03-02', link: 0 }),
  Object.freeze({
    origin: 2,
    workload: 'Campaigns',
    stage: 'demo',
    date: '2026-04-04',
    link: null,
  }),
  Object.freeze({
    origin: 3,
    workload: 'Ledger',
    stage: 'production',
    date: '2026-05-01',
    link: 1,
    speaker: 'Rin',
    affiliation: 'Alder',
    start: 91,
    end: 108,
  }),
] as const);
