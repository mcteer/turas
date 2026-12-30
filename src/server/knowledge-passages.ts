import { createHash } from 'node:crypto';
import type { Audience } from './knowledge-contract.ts';
import { type Passage, parseUnits, reconstruct, type Unit } from './knowledge-parser.ts';

/** Resolved inside the trusted storage reader, never deserialized from chat. */
export type Source = {
  id: string;
  workspace: string;
  customer: string | null;
  audience: Audience;
  generation: string;
  epoch: number;
  policy: number;
  active: boolean;
  expires: number | null;
  supported: boolean;
  units: readonly Unit[];
  permitted: readonly string[];
};
type Projection = Passage & { basis: string };
function select(source: Source, now: number) {
  if (
    !source.active ||
    !source.supported ||
    !Number.isFinite(now) ||
    (source.expires !== null && (!Number.isFinite(source.expires) || source.expires <= now)) ||
    (source.customer === null) !== (source.audience === 'shared')
  )
    return null;
  const units = source.units.filter((u) => source.permitted.includes(u.id));
  if (!units.length || units.length !== source.permitted.length) return null;
  const basis = createHash('sha256')
    .update(
      JSON.stringify([
        source.id,
        source.workspace,
        source.customer,
        source.audience,
        source.generation,
        source.epoch,
        source.policy,
        units.map((u) => [u.id, u.path, u.text, u.kind, u.header, u.warning]),
      ]),
    )
    .digest('hex');
  return { units, basis };
}

export function project(source: Source, now: number, count: (s: string) => number): Projection[] {
  const current = select(source, now);
  return current
    ? parseUnits(current.units, count).map((p) => ({ ...p, basis: current.basis }))
    : [];
}

/** No partial citation when the original, a warning or its clearance changes. */
export function hydrate(passage: Projection, source: Source | null, now: number) {
  if (!source) return null;
  const current = select(source, now);
  if (
    !current ||
    current.basis !== passage.basis ||
    !passage.locations.length ||
    createHash('sha256').update(passage.text).digest('hex') !== passage.digest
  )
    return null;
  try {
    for (const loc of passage.locations)
      if (reconstruct(current.units, loc) !== passage.text) return null;
    return current.units.filter((u) => passage.locations.some((l) => l.unit === u.id));
  } catch {
    return null;
  }
}

import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';

/** Trusted transaction only. Lock the source and generation until its text
 * and dispatch intents commit together. No network access inside this call. */
export async function persistProjection(
  client: Client,
  source: Source,
  passages: Projection[],
  now: number,
) {
  const { workspace, generation, id, epoch, customer, audience, policy } = source;
  const locked = await client.query(
    `SELECT s.id FROM knowledge.source s
 JOIN knowledge.generation g ON g.workspace=s.workspace
 JOIN knowledge.revision r ON (r.workspace,r.id)=(s.workspace,s.revision)
 WHERE (s.workspace,g.id,s.id,s.epoch,s.audience)=($1,$2,$3,$4,$5)
 AND s.customer IS NOT DISTINCT FROM $6::uuid AND s.active AND r.state='active'
 AND (r.expires IS NULL OR r.expires>clock_timestamp()) AND g.state IN ('active','building')
 AND r.body=$7 AND g.parser='unit-v1' AND g.tokenizer='cl100k_base'
 FOR UPDATE OF s FOR SHARE OF g,r`,
    [workspace, generation, id, epoch, audience, customer, source.units[0]?.text],
  );
  if (locked.rowCount !== 1 || source.units.length !== 1 || !passages.length)
    throw Error('obsolete source');
  for (const p of passages) {
    if (!hydrate(p, source, now)) throw Error('invalid passage');
    const passage = randomUUID();
    await client.query(
      `WITH stored AS (
 INSERT INTO knowledge.passage(workspace,generation,id,source,epoch,ordinal,body,digest,basis,locators)
 VALUES ($1,$2,$3,$4,$5,$6,$7,decode($8,'hex'),decode($9,'hex'),$10::jsonb)
 RETURNING workspace,generation,id,source,epoch,digest)
 INSERT INTO knowledge.job(workspace,generation,passage,source,epoch,digest,state,due,destination,policy)
 SELECT workspace,generation,id,source,epoch,digest,'queued',clock_timestamp(),'isolated',$11 FROM stored`,
      [
        workspace,
        generation,
        passage,
        id,
        epoch,
        p.ordinal,
        p.text,
        p.digest,
        p.basis,
        JSON.stringify(p.locations),
        policy,
      ],
    );
  }
}
