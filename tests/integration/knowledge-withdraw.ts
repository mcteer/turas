import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { preparePractice, type ReviewRow } from '../../src/server/knowledge-review.ts';
import { tenants } from './data-fixtures.ts';
import { requireCondition as ensure } from './run.ts';

/** Scoped service calls under one rollback boundary. No table access or role switching. */
export async function inspectWithdrawal(
  client: Client,
  admin: string,
  user: string,
  second: string,
) {
  const { alder, birch } = tenants[0];
  const queue = async (token: string, customer = alder) =>
    (
      await client.query<{ item: ReviewRow }>('SELECT knowledge.review($1,$2,NULL) AS item', [
        token,
        customer,
      ])
    ).rows.map((r) => r.item);
  const submit = async (token: string, body: string, prior?: string, support?: string) => {
    const saved = await client.query(
      'SELECT * FROM knowledge.submit($1,$2,$3,$4,$5,$6,$7,$8,false,$9)',
      [
        token,
        alder,
        randomUUID(),
        support ? 'shared' : 'delivery',
        'Procurement',
        body,
        '2026-03-01',
        prior ?? null,
        support ?? null,
      ],
    );
    ensure(saved.rowCount === 1);
    const item = (await queue(admin))[0];
    ensure(item.body === body && item.state === 'pending');
    return item;
  };
  const decide = async (
    token: string,
    row: ReviewRow,
    choice: string,
    note = '',
    key: string = randomUUID(),
    spans: number[][] | null = null,
  ) =>
    (
      await client.query('SELECT knowledge.decide($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS receipt', [
        token,
        alder,
        key,
        row.revision,
        row.digest,
        row.audience,
        row.expected,
        choice,
        note,
        spans && JSON.stringify(spans),
      ])
    ).rows[0].receipt;
  const search = async (scope: string) =>
    (
      await client.query(
        `SELECT body,citation FROM knowledge.current_generation($1,$2) g
 CROSS JOIN LATERAL knowledge.search($1,$2,$3,g.generation,'rehearsal',NULL,ARRAY[]::text[])`,
        [user, alder, scope],
      )
    ).rows;
  await client.query('BEGIN');
  try {
    const first = await submit(user, 'Alder rehearsal draft');
    ensure(
      !(await queue(user)).length &&
        !(await queue(admin, birch)).length &&
        !(await search('delivery')).length,
    );
    ensure(!(await decide(user, first, 'approve')) && !(await decide(admin, first, 'return', ' ')));
    ensure(await decide(admin, first, 'return', 'Include verification'));
    const corrected = await submit(user, 'Alder rehearsal verified', first.revision);
    ensure(corrected.history.length === 1 && corrected.prior === first.body);
    const key = randomUUID();
    const receipt = await decide(admin, corrected, 'approve', '', key);
    ensure(receipt && receipt === (await decide(admin, corrected, 'approve', '', key)));
    ensure(
      !(await decide(admin, corrected, 'approve', 'altered', key)) &&
        !(await decide(second, corrected, 'return', 'late')),
    );
    const shared = await submit(
      admin,
      'Verify every cafe\u0301 rehearsal.',
      undefined,
      corrected.revision,
    );
    ensure(
      shared.support === corrected.body &&
        !(await decide(admin, shared, 'approve')) &&
        !(await decide(admin, shared, 'return', 'self')),
    );
    ensure(!(await decide(second, { ...shared, digest: '0'.repeat(64) }, 'approve')));
    ensure(await decide(second, shared, 'approve'));
    const safe = await search('shared');
    ensure(safe.length === 1 && safe[0].body === shared.body.normalize('NFC'));
    const proof = safe[0].citation;
    ensure(proof.text === shared.body && proof.locations.length === 1);
    const [span] = proof.locations;
    ensure(span.start === 0 && span.end === Array.from(shared.body).length);
    const updated = await submit(user, 'Alder rehearsal replaced', corrected.revision);
    ensure(!(await decide(admin, { ...updated, expected: null }, 'approve')));
    ensure((await search('delivery'))[0].body === corrected.body);
    ensure(!(await decide(second, updated, 'approve', '', randomUUID(), [[1, 4]])));
    ensure((await search('delivery'))[0].body === corrected.body);
    await client.query('SAVEPOINT replacing');
    ensure(await decide(second, updated, 'approve'));
    ensure(!(await search('shared')).length && (await search('delivery'))[0].body === updated.body);
    await client.query('ROLLBACK TO SAVEPOINT replacing');
    const active = (await queue(admin)).find((r) => r.revision === corrected.revision);
    ensure(active && active.state === 'active');
    ensure(!(await decide(admin, active, 'remove', '')));
    ensure(await decide(admin, active, 'remove', 'Support withdrawn'));
    ensure(!(await search('delivery')).length && !(await search('shared')).length);
    ensure(!(await decide(second, updated, 'approve')));
    const long = await submit(user, 'A longer rehearsal note. '.repeat(400));
    const spans = preparePractice(long);
    ensure(spans.length > 1 && (await decide(second, long, 'approve', '', randomUUID(), spans)));
    ensure((await search('delivery')).length > 0);
  } finally {
    await client.query('ROLLBACK');
  }
}
