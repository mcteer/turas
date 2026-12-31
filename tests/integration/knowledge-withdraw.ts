import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { lookupPractice } from '../../src/server/knowledge-delivery.ts';
import {
  lessonProposal,
  preparePractice,
  type ReviewRow,
} from '../../src/server/knowledge-review.ts';
import { tenants } from './data-fixtures.ts';
import { requireCondition as ensure } from './run.ts';

/** Scoped service calls under one rollback boundary. No table access or role switching. */
export async function inspectWithdrawal(
  client: Client,
  contender: Client,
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
    connection = client,
  ) =>
    (
      await connection.query('SELECT knowledge.decide($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS receipt', [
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
    // Hold the winning write open while another authorized session tries to
    // return this exact version. A timeout is a refusal, never an approval.
    await contender.query('BEGIN');
    try {
      await contender.query("SET LOCAL lock_timeout='200ms'");
      const conflict = await decide(
        second,
        corrected,
        'return',
        'Competing review',
        randomUUID(),
        null,
        contender,
      ).then(
        () => false,
        (error: unknown) => (error as { code?: string }).code === '55P03',
      );
      ensure(conflict);
    } finally {
      await contender.query('ROLLBACK');
    }
    const winner = (await queue(admin)).find((item) => item.revision === corrected.revision);
    ensure(
      winner?.state === 'active' &&
        winner.history.filter((x) => x.revision === corrected.revision).length === 1,
    );
    ensure(
      !(await decide(admin, corrected, 'approve', 'altered', key)) &&
        !(await decide(second, corrected, 'return', 'late')),
    );
    // Exercise the new lesson through the actual moderated intake. Roll back
    // this branch so the existing Unicode and competing revision probes
    // still start from the original independent fixture.
    await client.query('SAVEPOINT lesson');
    const proposed = lessonProposal(
      {
        key: randomUUID(),
        subject: alder,
        support: corrected.revision,
        author: tenants[0].admin.actor,
        operator: tenants[0].user.actor,
        outcome: randomUUID(),
        observed: '2026-03-01T00:00:00.000Z',
        lesson: 'duplicate-approval',
      },
      () => winner.state === 'active' && winner.revision === corrected.revision,
    );
    ensure(proposed?.action === 'contribute' && proposed.audience === 'shared');
    const contribute = async () =>
      (
        await client.query(
          'SELECT receipt FROM knowledge.submit($1,$2,$3,$4,$5,$6,$7,NULL,false,$8)',
          [
            admin,
            proposed.subject,
            proposed.key,
            proposed.audience,
            proposed.category,
            proposed.text,
            proposed.observed,
            proposed.support,
          ],
        )
      ).rows[0]?.receipt;
    const pending = await contribute();
    ensure(pending && pending === (await contribute()));
    const lesson = (await queue(admin)).find((item) => item.body === proposed.text);
    const readLesson = async () =>
      (
        await client.query(
          `SELECT body FROM knowledge.current_generation($1,$2) g
       CROSS JOIN LATERAL knowledge.search($1,$2,'shared',g.generation,'approval',NULL,ARRAY[]::text[])`,
          [user, alder],
        )
      ).rows;
    ensure(lesson && lesson.state === 'pending' && !(await readLesson()).length);
    ensure(!(await decide(admin, lesson, 'approve')) && (await decide(second, lesson, 'approve')));
    const available = await readLesson();
    ensure(available.length === 1 && available[0].body === proposed.text);
    ensure(await decide(admin, winner, 'remove', 'Lesson evidence withdrawn'));
    ensure(!(await readLesson()).length);
    await client.query('ROLLBACK TO SAVEPOINT lesson');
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
    // Exercise the same ranked, twice-hydrated reader as chat. A shared
    // projection must cite its own publication, never the source revision.
    const lookup = () =>
      lookupPractice(
        client,
        user,
        {
          ...tenants[0].user,
          role: 'User',
          subject: alder,
          policy: 1,
          access: 1,
          expires: Date.now() + 10_000,
          permissions: ['search'],
          audiences: ['delivery', 'shared'],
        },
        { version: 1, action: 'search', subject: alder, query: 'rehearsal', keys: [] },
        AbortSignal.timeout(5000),
      );
    const hits = await lookup();
    ensure(hits?.length === 2);
    ensure(hits.some((hit) => hit.revision === corrected.revision && hit.text === corrected.body));
    const proof = safe[0].citation;
    ensure(proof.revision !== shared.revision && proof.revision !== corrected.revision);
    ensure(hits.some((hit) => hit.revision === proof.revision && hit.text === shared.body));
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
    ensure((await lookup()) === null);
    ensure(!(await decide(second, updated, 'approve')));
    const long = await submit(user, 'A longer rehearsal note. '.repeat(400));
    const spans = preparePractice(long);
    ensure(spans.length > 1 && (await decide(second, long, 'approve', '', randomUUID(), spans)));
    ensure((await search('delivery')).length > 0);
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Hold synthetic downstream work across suspension and verify the source
 * epoch blocks release even when the physical passage still exists. */
export async function inspectConsumers(client: Client, workspace: string, source: string) {
  const draft = randomUUID(),
    exported = randomUUID();
  await client.query('SAVEPOINT downstream');
  try {
    await client.query(
      `INSERT INTO knowledge.dependency(workspace,source,epoch,consumer,kind)
       VALUES($1,$2,1,$3,'draft'),($1,$2,1,$4,'export')`,
      [workspace, source, draft, exported],
    );
    const visible = async () =>
      (
        await client.query(
          `SELECT d.consumer FROM knowledge.dependency d JOIN knowledge.source s
       ON (s.workspace,s.id,s.epoch)=(d.workspace,d.source,d.epoch)
       WHERE d.workspace=$1 AND d.source=$2 AND NOT d.stale AND s.active`,
          [workspace, source],
        )
      ).rowCount;
    ensure((await visible()) === 2);
    await client.query('SELECT knowledge.retire($1,$2)', [workspace, source]);
    ensure((await visible()) === 0);
    const stale = await client.query(
      `SELECT d.kind FROM knowledge.dependency d WHERE d.workspace=$1 AND d.source=$2 AND d.stale
       AND EXISTS(SELECT FROM knowledge.passage p WHERE p.workspace=d.workspace AND p.source=d.source)
       ORDER BY d.kind`,
      [workspace, source],
    );
    ensure(
      stale.rowCount === 2 && stale.rows[0].kind === 'draft' && stale.rows[1].kind === 'export',
    );
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT downstream');
  }
}
