import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { readIssues } from '../../src/server/knowledge-issues.ts';
import { recordRiskFinding } from '../../src/server/research-risk.ts';
import { requireCondition as ensure } from './run.ts';

/** Use real approved 002 evidence under the existing Admin-only function.
 * The caller owns a rolled-back synthetic transaction. */
export async function inspectFindings(
  client: Client,
  capability: string,
  subject: string,
  support: string,
  digest: string,
) {
  const event = {
    turn: randomUUID(),
    subject,
    support,
    digest,
    vendor: 'Example',
    component: 'Approval',
    conditions: 'two systems',
    version: '1.2.0',
    key: 'SYN-DUPLICATE',
    mitigation: 'Reconcile by reference',
  };
  const submit = (row: typeof event) => recordRiskFinding(client, capability, row);
  const initial = await submit(event);
  ensure(initial?.coverage === 'complete' && initial.observation && initial.issue);
  const retry = await submit({ ...event });
  ensure(retry?.observation === initial.observation);
  ensure(!(await submit({ ...event, mitigation: 'Different payload' })));
  const other = await submit({ ...event, key: 'SYN-MISSING' });
  ensure(other?.coverage === 'complete' && other.issue !== initial.issue);
  const next = await submit({ ...event, turn: randomUUID() });
  ensure(next?.issue === initial.issue && next.observation !== initial.observation);
  const found = await readIssues(client, capability, subject, event.key, event.version);
  ensure(
    found.length === 1 &&
      found[0].issue === initial.issue &&
      found[0].observations === 2 &&
      found[0].status === 'lead',
  );
  ensure(
    (await submit({ ...event, turn: randomUUID(), support: randomUUID() }))?.coverage === 'gap',
  );
}
