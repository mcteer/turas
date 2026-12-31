// Fixed-point microdollars. A reservation consumes attempts even if a
// provider's response is lost. Settle costs from authoritative receipts only.
const limits = {
  account: { attempts: 4, research: 0, micros: 250000, ms: 20000 },
  research: { attempts: 12, research: 10, micros: 2000000, ms: 100000 },
  plan: { attempts: 20, research: 16, micros: 5000000, ms: 180000 },
} as const;
type Kind = keyof typeof limits;
type Charge = number | 'unknown';
type Lookup = 'search' | 'read' | 'embedding';
type Attempt = {
  lookup?: Lookup;
  step: string;
  ordinal: number;
  ceiling: number;
  charge: Charge | null;
};
export type Budget = {
  kind: Kind;
  started: number;
  last: number;
  humanMs: number;
  paused: boolean;
  research: number;
  attempts: Attempt[];
};
const valid = (value: number) => Number.isSafeInteger(value) && value >= 0;
export function openBudget(kind: Kind, now: number): Budget {
  if (!Object.hasOwn(limits, kind) || !valid(now) || !valid(now + limits[kind].ms))
    throw Error('invalid work envelope');
  return { kind, started: now, last: now, humanMs: 0, paused: false, research: 0, attempts: [] };
}
export function remaining(b: Budget, now: number) {
  const limit = limits[b.kind];
  const held = b.attempts.reduce(
    (sum, a) => sum + (typeof a.charge === 'number' ? a.charge : a.ceiling),
    0,
  );
  return {
    attempts: limit.attempts - b.attempts.filter((a) => !a.lookup).length,
    research: limit.research - b.research,
    micros: limit.micros - held,
    ms: valid(now) && now >= b.last ? Math.max(0, b.started + limit.ms - now) : 0,
  };
}
export function reserve(
  b: Budget,
  step: string,
  prices: readonly number[],
  research: number,
  now: number,
): Budget | null {
  const left = remaining(b, now);
  if (
    b.paused ||
    !left.ms ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(step) ||
    b.attempts.some((a) => a.step === step) ||
    !valid(research) ||
    research > left.research ||
    prices.length < 1 ||
    prices.length > Math.min(2, left.attempts) ||
    !Array.from(prices).every((p) => valid(p) && p > 0) ||
    prices.reduce((sum, n) => sum + n, 0) > left.micros
  )
    return null;
  return {
    ...b,
    last: now,
    research: b.research + research,
    attempts: [
      ...b.attempts,
      ...prices.map((ceiling, index) => ({ step, ordinal: index + 1, ceiling, charge: null })),
    ],
  };
}
// Search and read attempts consume public operations. Embeddings share
// the money ceiling but are neither inference nor public search operations.
export function reserveLookup(
  b: Budget,
  step: string,
  lookup: Lookup,
  ceiling: number,
  now: number,
): Budget | null {
  const left = remaining(b, now);
  const operations = lookup === 'embedding' ? 0 : 1;
  if (
    b.kind !== 'research' ||
    b.paused ||
    !left.ms ||
    operations > left.research ||
    !['search', 'read', 'embedding'].includes(lookup) ||
    !valid(ceiling) ||
    !ceiling ||
    ceiling > left.micros ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(step) ||
    b.attempts.some((a) => a.step === step) ||
    (lookup === 'embedding' && b.attempts.some((a) => a.lookup === 'embedding'))
  )
    return null;
  return {
    ...b,
    last: now,
    research: b.research + operations,
    attempts: [...b.attempts, { step, lookup, ordinal: 1, ceiling, charge: null }],
  };
}
export function settle(b: Budget, step: string, ordinal: number, charge: Charge): Budget | null {
  const target = b.attempts.find((a) => a.step === step && a.ordinal === ordinal);
  if (
    !target ||
    typeof target.charge === 'number' ||
    target.charge === charge ||
    (charge !== 'unknown' && (!valid(charge) || charge > target.ceiling))
  )
    return null;
  return { ...b, attempts: b.attempts.map((a) => (a === target ? { ...a, charge } : a)) };
}
export function waiting(b: Budget, now: number, paused: boolean): Budget | null {
  if (!remaining(b, now).ms || paused === b.paused) return null;
  return { ...b, paused, last: now, humanMs: b.humanMs + (paused ? 0 : now - b.last) };
}
export function primaryDeadline(now: number, end: number, validation: number, backup: number) {
  if (![now, end, validation, backup].every(valid) || end <= now || validation >= end - now)
    return null;
  const window = end - now - validation;
  const deadline = end - validation - Math.max(backup, Math.ceil(window / 3));
  return deadline > now ? deadline : null;
}
