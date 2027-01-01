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
export type ViewRequest = { version: 1 } & (
  | { action: 'engagements' }
  | { action: 'rememberList'; selection: string; state: ListPosition }
  | { action: 'engagement'; selection: string }
  | { action: 'saveEntry'; selection: string; entry: EntryInput }
  | { action: 'directory'; cursor?: string }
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
  | { status: 'complete'; brief: { revision: string; observed: string; answer: string } }
  | {
      status: 'complete';
      engagements: EngagementSummary[];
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
export type ViewAdapter = (request: ViewRequest, signal: AbortSignal) => Promise<ViewResult>;

export type Profile = {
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
  timeline: { kind: string; date: string; text: string; historicalRule: string | null }[];
  products: { revision: string; name: string; kind: string; version: string | null }[];
};
