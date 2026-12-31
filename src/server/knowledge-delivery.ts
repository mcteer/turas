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
    // A missing prior must not prevent a fresh check, or vice versa.
    const [lookup, check] = await Promise.allSettled([
      (async () => structuredClone(await ports.load()))(),
      (async () => (q.solution && ports.authorized() ? ports.discover() : null))(),
    ]);
    if (!ports.authorized()) return blocked;
    if (lookup.status !== 'fulfilled' || check.status !== 'fulfilled') return partial;
    const receipt = check.value;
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
    const items = lookup.value;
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
          !x.text.isWellFormed() ||
          createHash('sha256').update(x.text, 'utf8').digest('hex') !== x.digest ||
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

import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import type { Search } from './knowledge-contract.ts';
import { authorizeKnowledge, type KnowledgeGrant } from './knowledge-policy.ts';
import { type PublicObservation, searchKnowledge } from './knowledge-search.ts';

/** Explicit reference lookup only. Leads and incomplete evidence never turn
 * into recommendations. A solution request must use releaseKnowledge. */
export async function lookupPractice(
  client: Client,
  capability: string,
  saved: KnowledgeGrant,
  cmd: Search,
  signal: AbortSignal,
) {
  const read = async () => {
    signal.throwIfAborted();
    const {
      rows: [current],
    } = await client.query(
      `SELECT a.*,g.generation,g.floor
 FROM knowledge.authority($1,$2) a CROSS JOIN knowledge.current_generation($1,$2) g`,
      [capability, cmd.subject],
    );
    if (
      !current ||
      !authorizeKnowledge(
        cmd,
        saved,
        {
          ...saved,
          workspace: current.workspace,
          principal: current.principal,
          actor: current.actor,
          role: current.kind,
          policy: current.policy,
          access: current.access_version,
          expires: current.expires.getTime(),
        },
        Date.now(),
      )
    )
      return null;
    const query = {
      workspace: current.workspace,
      generation: current.generation,
      floor: current.floor,
      query: cmd.query,
      keys: cmd.keys,
      scopes: [...saved.audiences],
    };
    const ranked = await searchKnowledge(client, capability, cmd.subject, query);
    if (ranked.gaps.includes('overflow') || ranked.gaps.includes('missing key')) return null;
    const evidence: { revision: string; checked: string; text: string }[] = [];
    for (const scope of query.scopes) {
      const selected = ranked.passages.filter((p) => p.scope === scope);
      if (!selected.length) continue;
      const found = await client.query(
        'SELECT id,citation FROM knowledge.search($1,$2,$3,$4,$5,NULL,$6)',
        [capability, cmd.subject, scope, query.generation, cmd.query.normalize('NFC'), cmd.keys],
      );
      for (const hit of selected) {
        const proof = found.rows.find((r) => r.id === hit.id)?.citation;
        if (
          !proof ||
          !validId(proof.revision) ||
          !proof.checked ||
          !proof.observed ||
          !Number.isSafeInteger(proof.epoch) ||
          proof.epoch < 1 ||
          createHash('sha256').update(proof.text).digest('hex') !== proof.digest ||
          !Array.isArray(proof.locations) ||
          !proof.locations.length
        )
          return null;
        const points = Array.from(proof.text as string);
        for (const l of proof.locations) {
          if (
            l.unit !== proof.revision ||
            !Number.isSafeInteger(l.start) ||
            !Number.isSafeInteger(l.end) ||
            l.start < 0 ||
            l.end > points.length ||
            l.end <= l.start ||
            points.slice(l.start, l.end).join('').normalize('NFC') !== hit.text
          )
            return null;
        }
        if (!evidence.some((e) => e.revision === proof.revision))
          evidence.push({ ...proof, scope, generation: query.generation });
      }
    }
    return evidence;
  };
  const before = await read();
  if (!before?.length || Buffer.byteLength(JSON.stringify(before)) > 23000) return null;
  const after = await read();
  if (signal.aborted || !isDeepStrictEqual(before, after) || saved.expires <= Date.now())
    return null;
  return before;
}

/** Deliver one observation, never a blanket conclusion about a solution.
 * Use the service's exact scope and condition lookup in the caller's locked
 * transaction. The new turn must have recorded its own evidence. */
export async function releasePublicFinding(
  receipt: Pick<PublicObservation, 'issue' | 'observation'>,
  load: () => Promise<PublicObservation[]>,
) {
  if (!validId(receipt.issue) || !validId(receipt.observation)) return null;
  try {
    const rows = structuredClone(await load());
    if (!rows.length || rows.length > 20) return null;
    const match = rows.find((row) => row.observation === receipt.observation);
    if (
      match?.fresh !== true ||
      !['affected', 'mitigated', 'fixed'].includes(match.status) ||
      ![match.revision, match.origin, match.passage].every(validId) ||
      !(match.verified instanceof Date) ||
      !Number.isFinite(match.verified.getTime()) ||
      rows.some((row) => row.issue !== receipt.issue || (row.fresh && row.status !== match.status))
    )
      return null;
    return isDeepStrictEqual(rows, await load()) ? match : null;
  } catch {
    return null;
  }
}

import { replayLocator } from './research-search.ts';
/** Re-resolve every cited origin before releasing even a cached report. */
export function releaseWorkloads(
  rows: readonly {
    workload: string;
    stage: string;
    date: string;
    citation: string;
    support: readonly { url: string; source: string; revision: string; origin: string }[];
    source: string;
  }[],
  resolve: (source: string) => { revision: string; origin: string; url: string } | null,
  current: () => boolean,
) {
  if (!current() || !rows.length) return null;
  const lines: string[] = [];
  for (const row of rows) {
    const urls: string[] = [];
    for (const ref of row.support) {
      const live = resolve(ref.source);
      if (
        !live ||
        live.revision !== ref.revision ||
        live.origin !== ref.origin ||
        live.url !== ref.url ||
        !replayLocator(live.url) ||
        !current()
      )
        return null;
      if (ref.source === row.source || row.stage === 'disputed') urls.push(live.url);
    }
    if (!urls.length) return null;
    const url = urls.join(' · ');
    const gap = row.stage === 'production' ? '' : 'Deployment unverified';
    lines.push(
      [row.workload, row.stage, row.date, row.citation, url, gap].filter(Boolean).join(' · '),
    );
  }
  return current() ? lines.join('\n') + '\nLimited to the evidence reviewed.' : null;
}
