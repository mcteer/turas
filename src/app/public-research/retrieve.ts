import type pg from 'pg';
import type { PublicReport } from '../../view/public-companies.ts';
import { embedPublic } from './embedding.ts';

// A correction invalidates the old vector immediately. A withdrawal removes
// both the evidence and its vectors through the foreign key.
const scoped = `WITH evidence AS (
 SELECT organization,source,products,finding,published::text,
 (observed AT TIME ZONE 'UTC')::date::text AS observed,
 organization||' | '||array_to_string(products,', ')||' | '||coalesce(finding,'unreviewed source') AS passage
 FROM public_research.evidence
 WHERE ($1::text IS NULL OR organization=$1) AND ($2::text IS NULL OR $2=ANY(products))
), active AS (
 SELECT e.*,v.embedding FROM evidence e LEFT JOIN public_research.embeddings v USING(organization,source,passage)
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
 SELECT organization,source,passage FROM active WHERE embedding IS NULL ORDER BY observed DESC,source LIMIT 30`,
        scope,
      );
      if (!(await allowed())) throw Error('expired');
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
      `, ranked AS (
 SELECT *,row_number() OVER (PARTITION BY organization ORDER BY finding IS NULL,published DESC NULLS LAST,source) AS position,
 embedding OPERATOR(public.<=>) $3::public.vector AS distance FROM active)
 SELECT organization,source,products,finding,published,observed FROM ranked WHERE position<=12
 ORDER BY finding IS NULL,distance NULLS LAST,published DESC NULLS LAST,organization,source LIMIT 240`,
    [...scope, vector],
  );
  return { reports: rows, indexed: vector !== null };
}

import { practices } from './patterns.ts';

// This path must never consult the named evidence collection, even on failure.
export async function anonymous(
  client: pg.Client,
  product: string,
  focus: string,
  query: string | null,
  signal: AbortSignal,
  allowed: () => Promise<boolean>,
) {
  let vector: string | null = null;
  if (query && (await allowed())) {
    try {
      const batch = await embedPublic(
        [query],
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      );
      console.info('Public pattern receipt', batch.generation, batch.tokens);
      vector = batch.vectors[0];
    } catch {
      console.warn('Pattern ranking unavailable');
    }
  }
  const { rows } = await client.query(
    `SELECT sector,product,purpose,control FROM public_research.patterns
 WHERE product=$1 AND (sector='general' OR sector=$2)
 AND (purpose<>'validation' OR $2='pci')
 ORDER BY (sector=$2) DESC,(purpose='validation') DESC,embedding OPERATOR(public.<=>) $3::public.vector,control LIMIT 6`,
    [product, focus, vector],
  );
  const patterns = rows.flatMap((row) => {
    const match = practices.find(
      (p) =>
        p.product === row.product &&
        p.purpose === row.purpose &&
        p.control === row.control &&
        p.sector === row.sector,
    );
    return match ? [match.text] : [];
  });
  return { reports: [], patterns, indexed: vector !== null };
}
