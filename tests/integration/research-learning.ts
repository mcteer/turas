import { releaseKnowledge } from '../../src/server/knowledge-delivery.ts';
import { id } from './research-oracle.ts';
import { requireCondition as ensure } from './run.ts';

/** Neither the current check nor the prior lookup may wait for the other. */
export async function inspectLearning() {
  const query = { turn: id(1), scope: id(2), version: '1.2.0', solution: true, urgent: false };
  let loading = false;
  let concurrent = false;
  const work = releaseKnowledge(query, {
    clock: () => 100,
    authorized: () => true,
    discover: async () => {
      await Promise.resolve();
      concurrent = loading;
      return { turn: query.turn, scope: query.scope, checked: 100, complete: true };
    },
    load: async () => {
      loading = true;
      return [];
    },
  });
  ensure((await work).status === 'partial' && concurrent);
}

export async function inspectLesson() {
  const { lessonProposal, verifiedReuse } = await import('../../src/server/knowledge-review.ts');
  const row = {
    key: id(1),
    subject: id(2),
    support: id(3),
    author: id(4).replace('0000', 'abcd'),
    operator: id(5),
    outcome: id(6),
    observed: '2026-03-01T00:00:00.000Z',
    lesson: 'duplicate-approval',
  };
  ensure(!lessonProposal({ ...row, operator: row.author.toUpperCase() }, () => true));
  const proposal = lessonProposal(row, () => true);
  ensure(
    proposal?.action === 'contribute' &&
      proposal.audience === 'shared' &&
      proposal.support === row.support &&
      !proposal.text.includes(row.subject),
  );
  for (const patch of [
    { operator: row.author },
    { outcome: null },
    { text: 'protected' },
    { lesson: 'unknown' },
    { subject: null },
  ]) {
    ensure(!lessonProposal({ ...row, ...patch }, () => true));
  }
  ensure(!lessonProposal(row, () => false));
  const publication = {
    revision: id(7),
    author: row.author,
    approver: id(8),
    outcome: row.outcome,
    approved: 100,
    team: id(20),
  };
  const result = {
    revision: id(7),
    operator: id(9),
    outcome: id(10).replace('0000', 'defa'),
    verified: 101,
    team: id(21),
    success: true,
    assisted: false,
  };
  ensure(verifiedReuse(publication, [result, result], () => true) === 1);
  for (const patch of [
    { verified: 99 },
    { team: publication.team },
    { success: false },
    { assisted: true },
    { operator: row.author.toUpperCase() },
    { outcome: result.outcome.toUpperCase() },
    { outcome: row.outcome },
    { revision: id(11) },
    { operator: row.author },
  ]) {
    ensure(verifiedReuse(publication, [{ ...result, ...patch }], () => true) === 0);
  }
  ensure(
    verifiedReuse({ ...publication, approver: row.author.toUpperCase() }, [result], () => true) ===
      null,
  );
  ensure(verifiedReuse({ ...publication, approver: row.author }, [result], () => true) === null);
  ensure(verifiedReuse(publication, [result], () => false) === null);
}
