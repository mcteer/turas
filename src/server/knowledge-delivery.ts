import { isDeepStrictEqual } from 'node:util';
import { validId } from './data-policy.ts';

type Question = {
  scope: string | null;
  turn: string;
  version: string;
  solution: boolean;
  urgent: boolean;
};
type Evidence = {
  id: string;
  epoch: number;
  revision: string;
  text: string;
  digest: string;
  version: string;
  verified: number;
  expires: number | null;
  conflict: boolean;
  applicable: boolean;
  warning: string;
};
type Ports = {
  clock: () => number;
  authorized: () => boolean;
  discover: () => Promise<{ turn: string; scope: string; complete: boolean; checked: number }>;
  load: () => Promise<Evidence[]>;
};

/** Session-bound callbacks must resolve full authorized parents each time.
 * Buffer until the release check. No retained private result for general chat. */
export async function releaseKnowledge(q: Question, ports: Ports) {
  const blocked = { status: 'blocked' } as const;
  const partial = { status: 'partial', gap: 'current support required' } as const;
  if (q.scope === null) return { status: 'general' } as const;
  if (!validId(q.scope) || !validId(q.turn) || !ports.authorized()) return blocked;
  try {
    const start = ports.clock();
    const receipt = q.solution ? await ports.discover() : null;
    if (!ports.authorized()) return blocked;
    if (
      q.solution &&
      (!receipt ||
        receipt.scope !== q.scope ||
        receipt.turn !== q.turn ||
        receipt.complete !== true ||
        !Number.isSafeInteger(receipt.checked) ||
        receipt.checked < start ||
        receipt.checked > ports.clock())
    )
      return partial;
    const items = structuredClone(await ports.load());
    if (!ports.authorized()) return blocked;
    const final = await ports.load();
    const now = ports.clock();
    if (!ports.authorized() || !isDeepStrictEqual(items, final)) return blocked;
    if (
      !Number.isSafeInteger(now) ||
      now < start ||
      !items.length ||
      items.some(
        (x) =>
          !validId(x.id) ||
          !validId(x.revision) ||
          !Number.isSafeInteger(x.epoch) ||
          x.epoch < 1 ||
          !x.text.trim() ||
          !/^[a-f0-9]{64}$/.test(x.digest) ||
          x.conflict !== false ||
          x.applicable !== true ||
          !q.version ||
          x.version !== q.version ||
          !Number.isSafeInteger(x.verified) ||
          x.verified > now ||
          now - x.verified > 7 * 86400000 ||
          (q.urgent && x.verified < start) ||
          (x.expires !== null && (!Number.isSafeInteger(x.expires) || x.expires <= now)),
      )
    )
      return partial;
    if (Buffer.byteLength(JSON.stringify(items)) > 24000) return partial;
    return { status: 'complete', items } as const;
  } catch {
    return ports.authorized() ? partial : blocked;
  }
}
