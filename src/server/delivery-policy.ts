import { validId } from './data-policy.ts';

export type DeliveryAction =
  | 'read'
  | 'activity'
  | 'note'
  | 'submit'
  | 'review'
  | 'coverage'
  | 'demonstrate'
  | 'verify'
  | 'accept'
  | 'transfer'
  | 'outcome';
type Audience = 'delivery' | 'team';
type Binding = Readonly<{
  workspace: string;
  customer: string;
  engagement: string;
  workload: string;
  actor: string;
  epoch: number;
}>;
export type DeliveryRequest = Binding & Readonly<{ action: DeliveryAction; audience: Audience }>;
/** Construct only after resolving current membership, purpose, assignment and field grants on the server. */
export type DeliveryGrant = Binding &
  Readonly<{
    role: 'Admin' | 'User' | 'Partner';
    active: boolean;
    assigned: boolean;
    from: number;
    until: number;
    actions: readonly DeliveryAction[];
    audiences: readonly Audience[];
  }>;

export function authorizeDelivery(
  g: DeliveryGrant | null,
  r: DeliveryRequest,
  now: number,
): boolean {
  if (
    g?.active !== true ||
    !Number.isSafeInteger(g.epoch) ||
    g.epoch < 1 ||
    g.epoch !== r.epoch ||
    ![now, g.from, g.until].every(Number.isSafeInteger) ||
    now < g.from ||
    now >= g.until ||
    !g.actions.includes(r.action) ||
    !g.audiences.includes(r.audience)
  )
    return false;
  for (const field of ['workspace', 'customer', 'engagement', 'workload', 'actor'] as const) {
    if (!validId(g[field]) || g[field] !== r[field]) return false;
  }
  // A retained role or receipt cannot authorize a write after reassignment.
  if (r.action !== 'read' && g.assigned !== true) return false;
  if (g.role === 'Partner')
    return (
      g.assigned &&
      r.audience === 'delivery' &&
      ['read', 'activity', 'demonstrate'].includes(r.action)
    );
  return g.role === 'Admin' || g.role === 'User';
}
