import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { readIssues, recordDiscovery } from '../../src/server/knowledge-issues.ts';
import { searchKnowledge } from '../../src/server/knowledge-search.ts';
import { knowledgeOracle } from './knowledge-oracle.ts';
import { inspectFindings } from './research-risk.ts';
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
      key: knowledgeOracle.risk.key,
      version: '1.2.0',
      mitigation: 'Test restoration',
      support,
      digest,
    };
    const first = await recordDiscovery(client, capability, input);
    ensure(first?.coverage === 'complete');
    const repeat = await recordDiscovery(client, capability, input);
    ensure(repeat?.observation === first.observation);
    const next = await recordDiscovery(client, capability, {
      ...input,
      turn: randomUUID(),
      version: '1.2.1',
      mitigation: 'Use the revised restore sequence for 1.2.1',
    });
    ensure(next?.issue === first.issue && next?.observation !== first.observation);
    const gap = await recordDiscovery(client, capability, {
      ...input,
      turn: randomUUID(),
      support: randomUUID(),
    });
    ensure(gap?.coverage === 'gap' && !gap.observation);
    const rows = await readIssues(client, capability, subject, input.key, input.version);
    ensure(
      rows.length === 1 &&
        rows[0].observations === 1 &&
        rows[0].receipts === 1 &&
        rows[0].status === 'lead',
    );
    const revised = await readIssues(client, capability, subject, input.key, '1.2.1');
    ensure(
      revised.length === 1 &&
        revised[0].issue === rows[0].issue &&
        revised[0].observations === 1 &&
        revised[0].receipts === 1,
    );
    const all = [...rows, ...revised];
    ensure(
      new Set(all.map((row) => row.issue)).size === knowledgeOracle.risk.issues &&
        all.reduce((n, row) => n + row.observations, 0) === knowledgeOracle.risk.observations &&
        all.reduce((n, row) => n + row.receipts, 0) === knowledgeOracle.risk.discoveryReceipts,
    );
    ensure((await readIssues(client, capability, subject, input.key, '1.2.2')).length === 0);
    ensure((await readIssues(client, capability, subject, 'Rollback', input.version)).length === 1);
    const active = await client.query('SELECT * FROM knowledge.current_generation($1,$2)', [
      capability,
      subject,
    ]);
    ensure(active.rowCount === 1);
    const query = { ...active.rows[0], query: 'Rollback', keys: [input.key], scopes: ['delivery'] };
    const found = await searchKnowledge(client, capability, subject, query);
    ensure(
      found.passages.length === 2 &&
        found.keyed.length === 2 &&
        found.gaps.includes('semantic coverage'),
    );
    // Exact versions never fall back to their neighbours. A literal error
    // uses substring semantics, with no SQL wildcard expansion.
    for (const [key, expected] of [
      ['1.2.0', 1],
      ['1.2.1', 1],
      ['1.2', 0],
      ['1.2.2', 0],
      ['literal:OUTAGE-7 Rollback', 2],
      ['literal:OUTAGE-%', 0],
    ] as const) {
      const exact = await searchKnowledge(client, capability, subject, {
        ...query,
        query: '',
        keys: [key],
      });
      ensure(
        exact.keyed.length === expected && exact.gaps.includes('missing key') === (expected === 0),
      );
    }
    const stale = await searchKnowledge(client, capability, subject, {
      ...query,
      generation: randomUUID(),
    });
    ensure(!stale.passages.length && !stale.keyed.length);
    const missing = await searchKnowledge(
      client,
      capability,
      subject,
      { ...query, keys: ['SYN-OUTAGE-8'] },
      [NaN],
    );
    ensure(!missing.keyed.length && missing.gaps.includes('missing key'));
    await inspectFindings(client, capability, subject, support, digest);
  } finally {
    await client.query('ROLLBACK');
  }
}
