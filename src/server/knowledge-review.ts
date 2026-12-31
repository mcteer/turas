import { countTokens } from '../worker/knowledge-tokenizer.ts';
import type { Writer } from './data-command.ts';
import { type Decision, type Knowledge, parseKnowledge } from './knowledge-contract.ts';
import { parseUnits } from './knowledge-parser.ts';
import { authorizeKnowledge, type KnowledgeGrant } from './knowledge-policy.ts';

export type ReviewRow = {
  revision: string;
  subject: string;
  expected: string | null;
  digest: string;
  audience: string;
  state: string;
  author: string;
  category: string;
  observed: string;
  body: string;
  number: number;
  prior: string | null;
  history: readonly { action: string; reason: string; at: string; revision: string }[];
  product?: string;
  tech?: string;
  support?: string | null;
};
export function canDecide(principal: string, row: ReviewRow, cmd: Decision) {
  return (
    !!parseKnowledge(cmd) &&
    row.subject === cmd.subject &&
    row.revision === cmd.revision &&
    row.expected === cmd.expected &&
    row.digest === cmd.digest &&
    row.audience === cmd.audience &&
    (cmd.decision === 'remove'
      ? row.state === 'active'
      : row.state === 'pending' && row.author !== principal)
  );
}

/** Input rows have already passed the scoped Admin query. Never paginate before filtering. */
export function reviewPage(rows: ReviewRow[], request: Extract<Knowledge, { action: 'list' }>) {
  const f = request.filters;
  for (const d of [f.from, f.to])
    if (
      d &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(d) ||
        !Number.isFinite(Date.parse(d)) ||
        new Date(d).toISOString().slice(0, 10) !== d)
    )
      throw Error('invalid date');
  if (f.from && f.to && f.from > f.to) throw Error('invalid range');
  const authorized = rows.filter((r) => r.subject === request.subject);
  const pending = authorized.filter((r) => r.state === 'pending').length;
  const filtered = authorized.filter((r) => {
    if (
      request.tab === 'pending'
        ? r.state !== 'pending'
        : r.state === 'pending' ||
          r.state === 'preparing' ||
          ((f.status ?? 'active') !== 'all' && r.state !== (f.status ?? 'active'))
    )
      return false;
    const day = r.observed.slice(0, 10);
    return (
      (!f.from || day >= f.from) &&
      (!f.to || day <= f.to) &&
      (!f.scope || f.scope === (r.audience === 'shared' ? 'shared' : 'customer')) &&
      (!f.category || r.category === f.category) &&
      (!f.author || f.author === r.author) &&
      (!f.product || f.product === r.product) &&
      (!f.tech || f.tech === r.tech) &&
      (!f.query ||
        [r.category, r.body, r.product, r.tech].some((v) =>
          v?.toLowerCase().includes(f.query.toLowerCase()),
        ))
    );
  });
  return {
    pending,
    total: filtered.length,
    items: filtered.slice(request.page * 8, request.page * 8 + 8),
  };
}

export function reviewKnowledge(write: Writer, capability: string, saved: KnowledgeGrant) {
  return async (raw: unknown) => {
    const cmd = parseKnowledge(raw);
    if (!cmd || !['inspect', 'list', 'decide'].includes(cmd.action) || saved.role !== 'Admin')
      return null;
    return write(async (client) => {
      const check = async () => {
        const {
          rows: [current],
        } = await client.query('SELECT * FROM knowledge.authority($1,$2)', [
          capability,
          cmd.subject,
        ]);
        if (
          !current ||
          !authorizeKnowledge(
            cmd,
            saved,
            {
              ...saved,
              workspace: current.workspace,
              principal: current.principal,
              actor: current.actor,
              role: current.kind,
              policy: current.policy,
              access: current.access_version,
              expires: current.expires.getTime(),
            },
            Date.now(),
          )
        )
          throw Error('unavailable');
      };
      await check();
      if (cmd.action === 'decide') {
        let spans: number[][] | null = null;
        if (cmd.decision === 'approve') {
          const {
            rows: [selected],
          } = await client.query<{ item: ReviewRow }>('SELECT knowledge.review($1,$2,$3) AS item', [
            capability,
            cmd.subject,
            cmd.revision,
          ]);
          if (!selected || selected.item.digest !== cmd.digest) return null;
          spans = preparePractice(selected.item);
        }
        const result = await client.query<{ receipt: string }>(
          'SELECT knowledge.decide($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS receipt',
          [
            capability,
            cmd.subject,
            cmd.key,
            cmd.revision,
            cmd.digest,
            cmd.audience,
            cmd.expected,
            cmd.decision,
            cmd.note,
            spans && JSON.stringify(spans),
          ],
        );
        await check();
        const receipt = result.rows[0]?.receipt;
        return receipt
          ? { status: 'complete' as const, coverage: 'committed' as const, receipt }
          : null;
      }
      if (cmd.action !== 'list' && cmd.action !== 'inspect') return null;
      const { rows } = await client.query<{ item: ReviewRow }>(
        'SELECT knowledge.review($1,$2,$3) AS item',
        [capability, cmd.subject, cmd.action === 'inspect' ? cmd.revision : null],
      );
      if (rows.length > 512) throw Error('narrow request');
      await check();
      if (cmd.action === 'inspect') return rows.length === 1 ? rows[0].item : null;
      const page = reviewPage(
        rows.map((r) => r.item),
        cmd,
      );
      return {
        ...page,
        items: page.items.map(
          ({ revision, state, category, number, observed, audience, body }) => ({
            revision,
            state,
            category,
            number,
            observed,
            audience,
            title: Array.from(body).slice(0, 80).join(''),
          }),
        ),
      };
    }).catch(() => null);
  };
}

/** Only offsets cross into SQL. Stored text is reconstructed from the locked
 * revision and duplicate passages retain every original occurrence. */
export function preparePractice(item: Pick<ReviewRow, 'body' | 'revision'>) {
  const passages = parseUnits(
    [{ id: item.revision, text: item.body, path: ['practice'], kind: 'text' }],
    countTokens,
  );
  return passages
    .flatMap((p) => p.locations.map((l) => [l.start, l.end]))
    .sort((a, b) => a[0] - b[0]);
}

import { shape, validateEnvelope } from './data-policy.ts';
import { handle } from './research-contract.ts';

/** Accept only a reviewed, generic rendering. Resolve the outcome and
 * permission to share under the intake lock before submitting for review.
 * The caller must still submit through intake, which cannot publish. */
export function lessonProposal(raw: unknown, authorized: (record: unknown) => boolean) {
  if (
    !validateEnvelope(raw) ||
    !shape(raw, [
      'key',
      'subject',
      'support',
      'author',
      'operator',
      'outcome',
      'observed',
      'lesson',
    ]) ||
    ![raw.key, raw.subject, raw.support, raw.author, raw.operator, raw.outcome].every(handle) ||
    raw.author === raw.operator ||
    raw.lesson !== 'duplicate-approval' ||
    !authorized(raw)
  )
    return null;
  return parseKnowledge({
    version: 1,
    action: 'contribute',
    key: raw.key,
    subject: raw.subject,
    support: raw.support,
    audience: 'shared',
    category: 'Process',
    observed: raw.observed,
    text: 'Reconcile the original approval by reference before retrying a request with an unknown outcome.',
  });
}

/** Count distinct later outcomes only. Approval and source health are
 * resolved from the protected service again after reading reuse records. */
export function verifiedReuse(
  publication: unknown,
  rows: readonly unknown[],
  current: (record: unknown) => boolean,
) {
  if (
    !validateEnvelope(publication) ||
    !shape(publication, ['revision', 'author', 'approver', 'outcome', 'approved', 'team']) ||
    ![
      publication.team,
      publication.revision,
      publication.author,
      publication.approver,
      publication.outcome,
    ].every(handle) ||
    publication.author === publication.approver ||
    typeof publication.approved !== 'number' ||
    !Number.isSafeInteger(publication.approved) ||
    publication.approved < 0 ||
    !Array.isArray(rows) ||
    !validateEnvelope(rows) ||
    !current(publication)
  )
    return null;
  const outcomes = new Set<string>();
  const used = [];
  for (const row of rows) {
    if (
      !shape(row, ['revision', 'operator', 'outcome', 'verified', 'team', 'success', 'assisted']) ||
      row.revision !== publication.revision ||
      !handle(row.team) ||
      row.team === publication.team ||
      row.success !== true ||
      row.assisted !== false ||
      !handle(row.operator) ||
      row.operator === publication.author ||
      !handle(row.outcome) ||
      row.outcome === publication.outcome ||
      typeof row.verified !== 'number' ||
      !Number.isSafeInteger(row.verified) ||
      row.verified <= publication.approved ||
      !current(row)
    )
      continue;
    outcomes.add(row.outcome);
    used.push(row);
  }
  return used.every((row) => current(row)) && current(publication) ? outcomes.size : null;
}
