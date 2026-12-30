import { randomUUID } from 'node:crypto';
import { validId } from './data-policy.ts';

type Lookup = (
  provider: 'exa' | 'context',
  question: string,
) => Promise<{
  id: string;
  status: 'gap' | 'sufficient' | 'outage' | 'prohibited';
  impact?: string;
}>;

// Only the synthetic rehearsal binds this adapter. Each follow-up has its
// own risk identity. An earlier gap receipt cannot buy a second fallback.
export function discovery(scope: string, allowed: () => boolean, lookup: Lookup) {
  const used = new Set<string>();
  let remaining = 10;
  return async (route: 'primary' | 'backup', text: string) => {
    const blocked = {
      outcome: 'blocked',
      reason: 'research-unavailable',
      risk: randomUUID(),
      route,
    } as const;
    const current = () => validId(scope) && allowed() && remaining > 0;
    if (text !== 'Which public versions support rollback?' || !current()) return blocked;
    try {
      remaining--;
      const receipt = await lookup('exa', text);
      if (
        !current() ||
        !validId(receipt.id) ||
        used.has(receipt.id) ||
        !(
          receipt.status === 'outage' ||
          (receipt.status === 'gap' && receipt.impact === 'compatibility')
        )
      )
        return blocked;
      used.add(receipt.id);
      remaining--;
      await lookup('context', text);
    } catch {
      /* An exception is not a classified outage receipt. */
    }
    return blocked;
  };
}

type Row = { scope: string; generation: number; key: string; match: 'exact' | 'keyword' };
export function keywordFallback(scope: string, current: () => boolean) {
  const queued = new Set<number>();
  return (rows: Row[], generation: number) => {
    if (
      !validId(scope) ||
      !current() ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      rows.length > 100
    )
      return null;
    const keys = new Set<string>();
    for (const match of ['exact', 'keyword'])
      for (const row of rows)
        if (
          row.scope === scope &&
          row.generation === generation &&
          validId(row.key) &&
          row.match === match
        )
          keys.add(row.key);
    if (!current()) return null;
    const retry = !queued.has(generation) && queued.size < 10;
    if (retry) queued.add(generation);
    return { keys: [...keys], semantic: false, retry };
  };
}
