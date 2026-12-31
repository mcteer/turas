import { createHash } from 'node:crypto';
import type { Client } from 'pg';
import { shape, validateEnvelope, validId } from './data-policy.ts';
import { recordDiscovery } from './knowledge-issues.ts';

type Candidate = Parameters<typeof recordDiscovery>[2];

/** The 004 ledger keys one observation per discovery and condition.
 * Derive a stable child identifier from the original turn and finding
 * coordinates. The proposed remedy stays in the checked payload so
 * changing it on retry is a conflict. The parent retains its original ID.
 * This only records leads. It cannot certify fixes or authorize publication. */
export async function recordRiskFinding(client: Client, capability: string, row: Candidate) {
  if (
    !validateEnvelope(row) ||
    !shape(row, [
      'subject',
      'turn',
      'vendor',
      'component',
      'conditions',
      'key',
      'version',
      'mitigation',
      'support',
      'digest',
    ]) ||
    ![row.turn, row.subject, row.support].every(validId)
  )
    return null;
  const coordinates = [
    'research-v1',
    row.turn.toLowerCase(),
    row.subject.toLowerCase(),
    row.vendor,
    row.component,
    row.conditions,
    row.key,
    row.version,
    row.support.toLowerCase(),
  ];
  const child = createHash('sha256').update(JSON.stringify(coordinates)).digest('hex').slice(0, 32);
  const turn = [
    child.slice(0, 8),
    child.slice(8, 12),
    child.slice(12, 16),
    child.slice(16, 20),
    child.slice(20),
  ].join('-');
  return recordDiscovery(client, capability, { ...row, turn });
}

import { handle } from './research-contract.ts';

/** Accept only protected, preverified adapter records. No excerpt, user
 * query, customer or workspace selector enters this public issue path. */
export async function recordPublicFinding(client: Client, capability: string, raw: unknown) {
  if (
    !validateEnvelope(raw) ||
    !shape(raw, [
      'chat',
      'turn',
      'generation',
      'scope',
      'operation',
      'revision',
      'passage',
      'origin',
      'digest',
      'identity',
      'status',
    ]) ||
    ![capability, raw.chat, raw.turn, raw.operation, raw.revision, raw.passage, raw.origin].every(
      handle,
    ) ||
    typeof raw.generation !== 'number' ||
    !Number.isSafeInteger(raw.generation) ||
    raw.generation < 1 ||
    raw.generation > 2147483647 ||
    ![raw.scope, raw.digest, raw.identity].every(
      (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
    ) ||
    typeof raw.status !== 'string' ||
    !['affected', 'mitigated', 'fixed', 'disputed', 'unknown'].includes(raw.status)
  )
    return null;
  const { rows } = await client.query<{ issue: string; observation: string }>(
    "SELECT issue,observation FROM turi_run.public_finding($1,$2,$3,$4,decode($5,'hex'),$6,$7,$8,$9,decode($10,'hex'),decode($11,'hex'),$12)",
    [
      capability,
      raw.chat,
      raw.turn,
      raw.generation,
      raw.scope,
      raw.operation,
      raw.revision,
      raw.passage,
      raw.origin,
      raw.digest,
      raw.identity,
      raw.status,
    ],
  );
  return rows.length === 1 && handle(rows[0].issue) && handle(rows[0].observation) ? rows[0] : null;
}
