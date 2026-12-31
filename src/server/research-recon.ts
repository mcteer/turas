import { isDeepStrictEqual } from 'node:util';
import { instant, shape, validateEnvelope } from './data-policy.ts';
import { handle, type ResearchIntent } from './research-contract.ts';
import { authorizeResearch, type ResearchScope } from './research-policy.ts';

/** Reconcile server-adjudicated passage references only. Retrieval owns the
 * source text, locator and revision. A model cannot supply these judgments. */
export function reconcileAdoption(
  brief: { scope: ResearchScope; claim: ResearchIntent },
  rows: readonly unknown[],
  now: number,
  current: () => boolean,
) {
  const { scope, claim } = brief;
  if (
    !current() ||
    claim.kind !== 'adoption' ||
    claim.action !== 'discovery' ||
    !authorizeResearch(claim, scope, scope, now, 'context') ||
    rows.length > 100
  )
    return null;
  const origins = new Set<string>();
  const pilot = new Map<string, string>();
  const production = new Map<string, string>();
  const negative = new Map<string, string>();
  for (const row of rows) {
    if (
      !validateEnvelope(row) ||
      !shape(row, [
        'scope',
        'claim',
        'passage',
        'origin',
        'revision',
        'event',
        'checked',
        'stage',
        'support',
        'authority',
      ]) ||
      !isDeepStrictEqual(row.scope, scope) ||
      row.claim !== claim.claim ||
      !handle(row.passage) ||
      !handle(row.origin) ||
      !handle(row.revision) ||
      !instant(row.event) ||
      !instant(row.checked) ||
      Date.parse(row.event) < Date.parse(claim.start) ||
      Date.parse(row.event) >= Date.parse(claim.end) ||
      Date.parse(row.checked) < Date.parse(row.event) ||
      Date.parse(row.checked) > now ||
      row.support !== 'direct' ||
      row.authority !== 'original'
    )
      continue;
    const group =
      row.stage === 'pilot'
        ? pilot
        : row.stage === 'production'
          ? production
          : row.stage === 'no-production'
            ? negative
            : null;
    if (!group) continue;
    origins.add(row.origin);
    if (!group.has(row.origin)) group.set(row.origin, row.passage);
  }
  if (!current()) return null;
  const status =
    negative.size && production.size ? 'disputed' : production.size ? 'supported' : 'unknown';
  return {
    pilot: [...pilot.values()],
    production: status === 'supported' ? [...production.values()] : [],
    status,
    origins: origins.size,
  };
}
