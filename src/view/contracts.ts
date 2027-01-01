export const tabs = [
  'Overview',
  'Products',
  'Maturity',
  'Engagements',
  'Sentiment',
  'Timeline',
] as const;
export type WorkEntry = {
  action: 'activity';
  day: string;
  hours: number;
  minutes: number;
  work: string;
  diagnosis: string;
  solution: string;
  result: string;
};
export type EntryInput = ({ action: 'note'; text: string } | WorkEntry) & {
  key: string;
  expected: string;
};
export type EngagementSummary = {
  profile: string;
  selection: string;
  customer: string;
  title: string;
  team: 'FDE' | 'Partner';
  lead: string;
  health: 'On Track' | 'At Risk' | 'Blocked' | null;
  percent: number | null;
  day: string | null;
  summary: string;
  assigned: boolean;
};
export type EngagementDetail = EngagementSummary & {
  head: string;
  start: string;
  target: string | null;
  today: string;
  goal: string;
  report: string;
  reportDay: string | null;
  history?: {
    revision: string;
    day: string;
    health: EngagementSummary['health'];
    summary: string;
    current: boolean;
  }[];
  reporting?: {
    baseline: string;
    evidence: string;
    action: 'submit' | 'review';
    pending: {
      revision: string;
      day: string;
      summary: string;
      blocker: string;
      next: string;
      health: string;
      recovery: string;
      complete: string[];
    } | null;
  };
  context?: {
    outcome: string;
    source: string;
    test: string | null;
    verified: boolean;
    forecast: string | null;
  } | null;
  coverage?: {
    kind: 'TAM' | 'account contact';
    own: boolean;
    commitments: { day: string; action: string }[];
  };
  reviews?: {
    days: 30 | 90;
    due: string;
    state: 'scheduled' | 'due' | 'overdue' | 'reviewed';
    outcome: 'independent' | 'corrective' | 'unknown' | null;
  }[];
  reviewedEffort: { from: string; through: string; minutes: number } | null;
  minutes: number | null;
  commitment: number | null;
  blocker: string | null;
  recovery: string | null;
  objectives: { id: string; title: string; owner: string; due: string; complete: boolean }[] | null;
  log: {
    id: string;
    day: string;
    author: string;
    minutes: number;
    work: string;
    diagnosis: string;
    solution: string;
    result: string;
  }[];
  notes: { id: string; day: string; author: string; text: string }[] | null;
  canNote: boolean;
  canLog: boolean;
};
export type ListPosition = {
  search: string;
  team: 'All' | 'Partner' | 'FDE';
  tab: 'All' | 'On Track' | 'At Risk' | 'Blocked' | 'My Engagements';
  key: number;
  direction: 1 | -1;
  scroll: number;
};
export type ReportInput = {
  key: string;
  expected: string;
  baseline: string;
  evidence: readonly string[];
  day: string;
} & (
  | {
      action: 'submit';
      complete: readonly string[];
      summary: string;
      health: 'On Track' | 'At Risk' | 'Blocked';
      recovery: 'open' | 'workaround' | 'exception' | 'verified';
      blocker: string;
      next: string;
    }
  | { action: 'review'; revision: string; decision: 'approve' | 'return'; reason: string }
);
export type CoverageInput = {
  key: string;
  expected: string;
  contact: string;
  day: string;
  commitment: string;
};
export type OutcomeInput = {
  key: string;
  due: string;
  evidence: string;
  followUp: { day: string; action: string } | null;
};
export type EntryReview =
  | { chat: string; action: 'prepare' }
  | { chat: string; action: 'confirm' | 'cancel'; token: string };
export type ViewRequest = { version: 1 } & (
  | { action: 'engagements' }
  | { action: 'reviewTarget'; customer: string; title: string; due: string }
  | { action: 'rememberList'; selection: string; state: ListPosition }
  | { action: 'engagement'; selection: string }
  | {
      action: 'transfer';
      selection: string;
      transfer: { key: string; expected: string };
      review: EntryReview;
    }
  | { action: 'outcome'; selection: string; outcome: OutcomeInput; review: EntryReview }
  | { action: 'coverage'; selection: string; coverage: CoverageInput; review: EntryReview }
  | { action: 'report'; selection: string; report: ReportInput; review: EntryReview }
  | { action: 'saveEntry'; selection: string; entry: EntryInput; review?: EntryReview }
  | { action: 'directory'; assessed?: true; cursor?: string }
  | {
      action: 'profile';
      selection: string;
      tab: (typeof tabs)[number];
      period: { from: string; to: string };
    }
  | { action: 'turn'; chat: string; turn: string; text: string; hint?: string }
);
export type DeliveryFact = {
  status: 'recovery-open' | 'recovery-closed';
  observedAt: string;
  proofNeeded: string;
};
// A score must be supplied by an authorized reader. Missing health is never a zero.
export function healthBand(score?: number) {
  if (score === undefined || !Number.isFinite(score) || score < 0 || score > 100)
    return 'Health unknown';
  return score >= 80 ? 'Healthy' : score >= 60 ? 'Watch' : 'At Risk';
}
export type Tile = {
  health?: number;
  stage?: number | null;
  selection: string;
  group: string;
  label: string;
  customer: string;
};
export type ViewResult =
  | { status: 'complete'; reviewTarget: string }
  | { status: 'complete'; preview: { token: string; summary: string; expires: number } }
  | { status: 'complete'; brief: { revision: string; observed: string; answer: string } }
  | {
      status: 'complete';
      engagements: EngagementSummary[];
      followUps?: {
        profile: string;
        title: string;
        reviews: NonNullable<EngagementDetail['reviews']>;
      }[];
      position?: ListPosition & { selection: string };
    }
  | { status: 'complete'; engagement: EngagementDetail; receipt?: string }
  | { status: 'conflict' | 'pending' }
  | { status: 'invalid' | 'unavailable' | 'needs_detail' | 'blocked' }
  | {
      status: 'complete' | 'partial';
      items: readonly Tile[];
      cursor?: string;
    }
  | { status: 'complete' | 'partial'; delivery: readonly DeliveryFact[] }
  | { status: 'complete' | 'partial'; profile: Profile | null }
  | { status: 'complete'; general: string };
// Only adapters with workload assessment support accept expanded directory requests.
export type ViewAdapter = ((request: ViewRequest, signal: AbortSignal) => Promise<ViewResult>) & {
  assessedDirectory?: true;
  // Bound by the service adapter. Fixtures use their own clock.
  profilePeriod?: Profile['period'];
};

export type Profile = {
  account?: {
    lifecycle: string;
    footprint: string;
    entryMotion: string;
    effectiveFrom: string;
  } | null;
  // Optional observations must come from the scoped workload response.
  healthHistory?: readonly { date: string; score: number }[];
  label: string;
  track: 'engineering' | 'business';
  revision: string;
  decidedAt: string;
  period: { from: string; to: string };
  stage: number | null;
  dimensions: { key: string; score: number | null; basis: string }[];
  milestones: {
    code: string;
    result: string;
    reason: string | null;
    next: string | null;
    proof: { revision: string; locator: string; relation: string }[];
  }[];
  operators: string[];
  measures: {
    definition: string;
    population: string;
    unit: string;
    baseline: string;
    observed: string;
    from: string;
    to: string;
    revision: string;
  }[];
  handoffs: { progress: string; test: string; accepted: string; independent: boolean }[];
  timeline: {
    kind: string;
    date: string;
    text: string;
    historicalRule: string | null;
    owner?: string | null;
    status?: string | null;
    due?: string | null;
  }[];
  products: {
    revision: string;
    name: string;
    kind: string;
    version: string | null;
    feature?: string | null;
    vendor?: string | null;
    environment?: string | null;
    entitlement?: string | null;
    from?: string;
    to?: string | null;
    adoption?: number;
    useCase?: string;
  }[];
};

// Use only the authorized projection. The first open stage can have several
// independent requirements and assessment rows can arrive in any order.
export function workloadBrief(p: Profile) {
  const latest = p.healthHistory?.at(-1);
  const gaps = p.milestones.filter((m) => m.next && /^S[1-7]\./.test(m.code));
  const first = Math.min(...gaps.map((m) => Number(m.code[1])));
  return [
    p.label + ' · ' + p.decidedAt.slice(0, 10),
    p.stage === null ? 'No Verified Stage' : 'Stage ' + p.stage,
    'Operator · ' + (p.operators.join(', ') || 'Unknown'),
    ...(latest ? [`Health · ${latest.score}% · ${latest.date.slice(0, 10)}`] : []),
    ...p.products.flatMap((item) =>
      item.adoption === undefined ? [] : [`${item.name} adoption · ${item.adoption}%`],
    ),
    ...p.measures.map(
      (m) => `${m.definition} · ${m.baseline} → ${m.observed} ${m.unit} · ${m.population}`,
    ),
    ...gaps.filter((m) => Number(m.code[1]) === first).map((m) => `${m.code} · ${m.next}`),
  ].join('\n');
}
