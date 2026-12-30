import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { readIssues, recordDiscovery } from '../../src/server/knowledge-issues.ts';
import { requireCondition as ensure } from './run.ts';

/** Recovery drill evidence is real synthetic 002 evidence. Reuse an issue
 * through a second turn without pretending the first verification is fresh. */
export async function inspectRisk(
  client: Client,
  capability: string,
  subject: string,
  support: string,
  digest: string,
) {
  await client.query('BEGIN');
  try {
    const input = {
      subject,
      turn: randomUUID(),
      vendor: 'Synthetic',
      component: 'Rollback',
      conditions: 'isolated restore',
      key: 'SYN-OUTAGE-7',
      version: '1.2.0',
      mitigation: 'Test restoration',
      support,
      digest,
    };
    const first = await recordDiscovery(client, capability, input);
    ensure(first?.coverage === 'complete');
    const repeat = await recordDiscovery(client, capability, input);
    ensure(repeat?.observation === first.observation);
    const next = await recordDiscovery(client, capability, { ...input, turn: randomUUID() });
    ensure(next?.issue === first.issue && next?.observation !== first.observation);
    const gap = await recordDiscovery(client, capability, {
      ...input,
      turn: randomUUID(),
      support: randomUUID(),
    });
    ensure(gap?.coverage === 'gap' && !gap.observation);
    const rows = await readIssues(client, capability, subject, input.key, input.version);
    ensure(rows.length === 1 && rows[0].observations === 2 && rows[0].receipts === 2);
    ensure((await readIssues(client, capability, subject, input.key, '1.2.1')).length === 0);
    ensure((await readIssues(client, capability, subject, 'Rollback', input.version)).length === 1);
  } finally {
    await client.query('ROLLBACK');
  }
}
