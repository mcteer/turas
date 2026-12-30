import type { Client } from 'pg';
import { validId } from './data-policy.ts';

type Discovery = {
  subject: string;
  turn: string;
  vendor: string;
  component: string;
  conditions: string;
  key: string;
  version: string;
  mitigation: string;
  support: string;
  digest: string;
};
type Observation = {
  issue: string | null;
  observation: string | null;
  coverage: 'complete' | 'gap';
};
const field = (s: string) =>
  typeof s === 'string' &&
  s.trim().length > 0 &&
  s.length <= 512 &&
  s.isWellFormed() &&
  !s.includes('\0');
/** Only controlled checks may supply observation references. The database
 * validates the admitted evidence and records a gap if the proof is missing. */
export async function recordDiscovery(client: Client, capability: string, d: Discovery) {
  const values = [d.vendor, d.component, d.conditions, d.key, d.version, d.mitigation];
  if (
    ![capability, d.subject, d.turn, d.support].every(validId) ||
    !values.every(field) ||
    !/^[a-f0-9]{64}$/.test(d.digest)
  )
    return null;
  const result = await client.query<Observation>(
    'SELECT * FROM knowledge.discover($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [capability, d.subject, d.turn, ...values, d.support, d.digest],
  );
  return result.rows[0] ?? null;
}

/** Targeted lookup stays available even when no embedding has arrived. */
export async function readIssues(
  client: Client,
  capability: string,
  subject: string,
  query: string,
  version: string,
) {
  if (![capability, subject].every(validId) || !field(query) || !field(version)) return [];
  return (
    await client.query<{ issue: string; observations: number; receipts: number; status: string }>(
      'SELECT * FROM knowledge.find_issue($1,$2,$3,$4)',
      [capability, subject, query, version],
    )
  ).rows;
}
