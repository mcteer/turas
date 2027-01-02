import type pg from 'pg';
import { type PublicReport, publicDecision, transferFor } from '../../view/public-companies.ts';
import { embedPublic } from './embedding.ts';

// A correction invalidates the old vector immediately. A withdrawal removes
// both the evidence and its vectors through the foreign key.
const scoped = `WITH evidence AS (
 SELECT organization,source,products,finding,published::text,
 CASE WHEN c.product IS NOT NULL THEN jsonb_build_object('product',c.product,'time',c.timecode,
   'reported',c.reported,'excerpt',c.excerpt) END AS clip,
 organization||' | '||c.product||' | Public transcript | '||c.excerpt AS transcript,
 (observed AT TIME ZONE 'UTC')::date::text AS observed,
 organization||' | '||array_to_string(products,', ')||' | '||coalesce(finding,'unreviewed source') AS passage
 FROM public_research.evidence e LEFT JOIN public_research.excerpts c USING(organization,source)
 WHERE ($1::text IS NULL OR organization=$1) AND ($2::text IS NULL OR $2=ANY(products) OR EXISTS (
 SELECT FROM public_research.profile_observations o WHERE o.organization=e.organization AND o.source=e.source AND o.signal=$2))
), active AS (
 SELECT e.*,v.embedding,t.embedding AS clip_vector FROM evidence e
 LEFT JOIN public_research.embeddings v USING(organization,source,passage)
 LEFT JOIN public_research.embeddings t ON (t.organization,t.source,t.passage)=(e.organization,e.source,e.transcript)
)`;

export async function retrieve(
  client: pg.Client,
  company: string | null,
  product: string | null,
  query: string | null,
  signal: AbortSignal,
  allowed: () => Promise<boolean>,
) {
  const scope = [company, product];
  let vector: string | null = null;
  if (query && (await allowed())) {
    try {
      const { rows } = await client.query<{
        organization: string;
        source: string;
        passage: string;
      }>(
        scoped +
          `
 SELECT organization,source,passage FROM (
 SELECT organization,source,transcript AS passage,observed,0 AS priority FROM active
 WHERE transcript IS NOT NULL AND clip_vector IS NULL
 UNION ALL SELECT organization,source,passage,observed,1 FROM active WHERE embedding IS NULL
 ) missing ORDER BY priority,observed DESC,source LIMIT 30`,
        scope,
      );
      if (!(await allowed())) throw Error('expired');
      // Fit both transcript and fact vectors into the existing single bounded request.
      let remaining = 12000 - query.length;
      const limit = rows.findIndex((row) => {
        remaining -= row.passage.length;
        return remaining < 0;
      });
      if (limit >= 0) rows.splice(limit);
      const batch = await embedPublic(
        [query, ...rows.map((row) => row.passage)],
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      );
      console.info('Public embedding receipt', batch.generation, batch.tokens);
      if (!(await allowed())) throw Error('expired');
      if (rows.length)
        await client.query(
          `INSERT INTO public_research.embeddings(organization,source,passage,embedding)
 SELECT organization,source,passage,value::public.vector FROM jsonb_to_recordset($1::jsonb)
 AS x(organization text,source text,passage text,value text) ON CONFLICT DO NOTHING`,
          [JSON.stringify(rows.map((row, i) => ({ ...row, value: batch.vectors[i + 1] })))],
        );
      vector = batch.vectors[0];
    } catch {
      console.warn('Public indexing unavailable');
    }
  }
  const { rows } = await client.query<PublicReport>(
    scoped +
      `, enriched AS (
 SELECT a.*,signals.story,signals.additional,greatest(a.observed,signals.last_seen) AS latest
 FROM active a CROSS JOIN LATERAL (
   SELECT coalesce(bool_or(o.signal='customer story'),false) AS story,
     coalesce(array_agg(o.signal ORDER BY o.signal) FILTER (WHERE o.signal<>'customer story' AND NOT o.signal=ANY(a.products)),'{}') AS additional,
     max((o.observed AT TIME ZONE 'UTC')::date)::text AS last_seen
   FROM public_research.profile_observations o WHERE o.organization=a.organization AND o.source=a.source
 ) signals
 ), ranked AS (
 SELECT *,row_number() OVER (PARTITION BY organization ORDER BY finding IS NULL,story DESC,(clip IS NOT NULL) DESC,latest DESC,published DESC NULLS LAST,source) AS position,
 bool_or(finding IS NOT NULL OR story) OVER (PARTITION BY organization) AS established,
 least(embedding OPERATOR(public.<=>) $3::public.vector,clip_vector OPERATOR(public.<=>) $3::public.vector) AS distance FROM enriched)
 SELECT organization,source,products,finding,published,observed,story,additional,latest,clip FROM ranked
 WHERE position<=12 AND ($1::text IS NOT NULL OR established)
 ORDER BY CASE WHEN $1::text IS NULL THEN position END,finding IS NULL,story DESC,distance NULLS LAST,latest DESC,published DESC NULLS LAST,organization,source LIMIT 720`,
    [...scope, vector],
  );
  return { reports: rows, indexed: vector !== null };
}

// This path must never consult the named evidence collection, even on failure.
export async function anonymous(
  client: pg.Client,
  product: string,
  focus: string,
  context: unknown,
  query: string | null,
  signal: AbortSignal,
  allowed: () => Promise<boolean>,
) {
  let vector: string | null = null;
  let candidate: string | undefined;
  const transfer = transferFor(product, focus, context);
  if (query && (await allowed())) {
    try {
      const batch = await embedPublic(
        transfer ? [query, transfer.constraint] : [query],
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      );
      console.info('Public pattern receipt', batch.generation, batch.tokens);
      vector = batch.vectors[0];
      candidate = batch.vectors[1];
    } catch {
      console.warn('Pattern ranking unavailable');
    }
  }
  const { rows } = await client.query(
    `SELECT series,guidance,ARRAY(SELECT json_build_object('control',p.control,'edition',d.edition,
        'prior_design',d.prior_design,'next_design',d.next_design,'outcome',d.outcome)
        FROM public_research.decisions d WHERE d.series=p.series ORDER BY d.edition DESC LIMIT 5) AS decisions
        FROM public_research.patterns p
 WHERE product=$1 AND (sector='general' OR sector=$2)
 AND (purpose<>'validation' OR $2='pci')
 ORDER BY (sector=$2) DESC,(purpose='validation') DESC,embedding OPERATOR(public.<=>) $3::public.vector,control LIMIT 6`,
    [product, focus, vector],
  );
  const patterns = rows.map((row) => row.guidance as string);
  // The comparison is advisory only. Similarity cannot change the approved
  // edition, introduce customer material, or establish compliance.
  const series = rows.map((row) => row.series as string);
  let related: string | undefined;
  if (transfer && candidate && (await allowed())) {
    const other = await client.query(
      `SELECT series,guidance FROM public_research.patterns
    WHERE sector='general' AND product=$1 AND purpose=$2
      AND (embedding OPERATOR(public.<=>) $3::public.vector)<=0.70
    ORDER BY embedding OPERATOR(public.<=>) $3::public.vector,control LIMIT 1`,
      [transfer.product, transfer.purpose, candidate],
    );
    related = other.rows[0]?.guidance;
    if (related) series.push(other.rows[0].series);
  }
  return {
    reports: [],
    patterns,
    series,
    decisions: rows.flatMap((row) => row.decisions).filter(publicDecision),
    related,
    indexed: vector !== null,
  };
}
