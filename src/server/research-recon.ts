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
  current: () => ResearchScope | null,
) {
  // Resolve the current assignment independently of the saved order, including
  // just before releasing evidence. A changed grant invalidates the batch.
  const { scope, claim } = brief;
  if (
    claim.kind !== 'adoption' ||
    claim.action !== 'discovery' ||
    !authorizeResearch(claim, scope, current(), now, 'context') ||
    !Array.isArray(rows) ||
    !validateEnvelope(rows)
  )
    return null;
  const origins = new Set<string>();
  const pilot = new Map<string, string>();
  const production = new Map<string, string>();
  const negative = new Map<string, string>();
  for (const row of rows) {
    if (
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
  if (!authorizeResearch(claim, scope, current(), now, 'context')) return null;
  const status =
    negative.size && production.size ? 'disputed' : production.size ? 'supported' : 'unknown';
  return {
    pilot: [...pilot.values()],
    production: status === 'supported' ? [...production.values()] : [],
    status,
    origins: origins.size,
  };
}

import { replayLocator } from './research-search.ts';

type Finding = {
  url: string;
  revision: string;
  origin: string;
  workload: string;
  stage: string;
  date: string;
  source: string;
  citation: string;
};

/** This input is adjudicated by the evidence service. Never accept model
 * assertions as verification, speaker attribution or caption alignment. */
export function workloadEvidence(
  brief: { scope: ResearchScope; claim: ResearchIntent },
  organization: string,
  rows: readonly unknown[],
  now: number,
  current: () => ResearchScope | null,
) {
  const { claim, scope } = brief;
  if (
    !Array.isArray(rows) ||
    !validateEnvelope(rows) ||
    claim.kind !== 'adoption' ||
    claim.action !== 'discovery' ||
    !authorizeResearch(claim, scope, current(), now, 'context')
  )
    return null;
  const groups = new Map<string, Finding[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const keys = [
      'operation',
      'scope',
      'claim',
      'parent',
      'proof',
      'locator',
      'url',
      'revision',
      'workload',
      'date',
      'origin',
      'stage',
      'source',
      'verified',
      'original',
    ];
    const recording = 'stage' in row && row.stage === 'production';
    if (recording) keys.push('speaker', 'affiliation', 'start', 'end', 'caption', 'attributed');
    if (
      !shape(row, keys) ||
      !isDeepStrictEqual(row.scope, scope) ||
      row.claim !== claim.claim ||
      !handle(row.operation) ||
      typeof row.url !== 'string' ||
      !replayLocator(row.url) ||
      !handle(row.revision) ||
      (recording
        ? row.proof !== 'recording' ||
          !handle(row.parent) ||
          row.operation === row.parent ||
          row.source !== row.locator
        : row.proof !== 'search' || row.parent !== null || row.locator !== null) ||
      row.verified !== true ||
      row.original !== true ||
      !handle(row.source) ||
      !handle(row.origin) ||
      typeof row.workload !== 'string' ||
      row.workload.length > 100 ||
      !/^([\p{L}\p{N}]+[ -])*[\p{L}\p{N}]+$/u.test(row.workload) ||
      typeof row.date !== 'string' ||
      !instant(row.date + 'T00:00:00Z') ||
      Date.parse(row.date) < Date.parse(claim.start) ||
      Date.parse(row.date) >= Date.parse(claim.end) ||
      Date.parse(row.date) > now ||
      typeof row.stage !== 'string' ||
      !['demo', 'pilot', 'production', 'no-production'].includes(row.stage)
    )
      continue;
    let citation = '';
    if (recording) {
      const reference = recordingReference(row, organization);
      if (!reference) continue;
      citation = reference.citation;
    }
    const key = JSON.stringify([row.workload, row.origin, row.stage]);
    if (seen.has(key)) continue;
    seen.add(key);
    const group = groups.get(row.workload) ?? [];
    group.push({
      url: row.url,
      revision: row.revision,
      origin: row.origin,
      workload: row.workload,
      date: row.date,
      stage: row.stage,
      source: row.source,
      citation,
    });
    groups.set(row.workload, group);
  }
  if (!authorizeResearch(claim, scope, current(), now, 'context')) return null;
  return [...groups.values()].map((group) => {
    const sorted = group.sort((a, b) => b.date.localeCompare(a.date));
    const support = sorted.map(({ source, revision, origin, url }) => ({
      source,
      revision,
      origin,
      url,
    }));
    if (
      sorted.some((x) => x.stage === 'production') &&
      sorted.some((x) => x.stage === 'no-production')
    )
      return { ...sorted[0], support, stage: 'disputed', citation: '' };
    return { ...sorted[0], support };
  });
}

/** Only attribution belongs in reasoning inputs. Offsets locate the cited
 * passage and cannot establish the recording length. */
export function recordingReference(row: Record<string, unknown>, organization: string) {
  if (
    row.attributed !== true ||
    row.caption !== 'matched' ||
    row.affiliation !== organization ||
    typeof row.speaker !== 'string' ||
    row.speaker.length > 100 ||
    !/^([\p{L}]+[ -])*[\p{L}]+$/u.test(row.speaker) ||
    typeof row.start !== 'number' ||
    typeof row.end !== 'number' ||
    !Number.isSafeInteger(row.start) ||
    !Number.isSafeInteger(row.end) ||
    row.start < 0 ||
    row.end <= row.start ||
    row.end > 86400
  )
    return null;
  return {
    attribution: { speaker: row.speaker, affiliation: organization },
    citation: row.speaker + ' (' + organization + '), ' + row.start + '–' + row.end + ' s',
  };
}
