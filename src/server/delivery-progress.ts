import { validId } from './data-policy.ts';
import { calendarDay } from './delivery-command.ts';

type Objective = Readonly<{ id: string; weight: number | null; complete: boolean }>;
type Rule = { kind: 'equal' } | { kind: 'weighted'; denominator: number };
function unique(rows: readonly { id: string }[]) {
  return (
    rows.every((row) => validId(row.id)) &&
    new Set(rows.map((row) => row.id.toLowerCase())).size === rows.length
  );
}

/** Pass null whenever the full reviewed set cannot be disclosed. Never pass a filtered subset. */
export function completion(rows: readonly Objective[] | null, rule: Rule | null) {
  if (!rows || !unique(rows) || rows.some((o) => typeof o.complete !== 'boolean')) return null;
  const completed = rows.filter((o) => o.complete).length;
  const counts = { completed, remaining: rows.length - completed };
  const unknown = { ...counts, percent: null };
  if (!rows.length || !rule || (rule.kind !== 'equal' && rule.kind !== 'weighted')) return unknown;
  let numerator = 0n,
    denominator = 0n;
  for (const row of rows) {
    const weight = rule.kind === 'equal' ? 1 : row.weight;
    if (weight === null || !Number.isSafeInteger(weight) || weight <= 0) return unknown;
    denominator += BigInt(weight);
    if (row.complete) numerator += BigInt(weight);
  }
  if (
    rule.kind === 'weighted' &&
    (!Number.isSafeInteger(rule.denominator) || BigInt(rule.denominator) !== denominator)
  )
    return unknown;
  const rounded = Number((200n * numerator + denominator) / (2n * denominator));
  return { ...counts, percent: counts.remaining ? Math.min(99, rounded) : 100 };
}

/** Input is the authorized current revision of each non-void activity in the engagement. */
export function effort(
  rows: readonly { id: string; day: string; minutes: number }[] | null,
  from: string,
  through: string,
) {
  if (!rows || !unique(rows) || !calendarDay(from) || !calendarDay(through) || from > through)
    return null;
  let period = 0,
    lifetime = 0;
  for (const { day, minutes } of rows) {
    if (!calendarDay(day) || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440)
      return null;
    lifetime += minutes;
    if (day >= from && day <= through) period += minutes;
  }
  return { period, lifetime };
}
