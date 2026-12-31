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
