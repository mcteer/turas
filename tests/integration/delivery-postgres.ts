import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { assertDeliveryMigration } from '../../scripts/baseline/storage-manifest.ts';
import { type DataRun, RehearsalFailure } from './data-run.ts';
import { requireCondition as ensure, sha } from './run.ts';

/** The rollback target must still support the 006 reader after reverting delivery. */
export async function inspectDelivery(client: Client, run: DataRun) {
  const bytes = readFileSync(new URL('./migrations/007-delivery.sql', import.meta.url));
  assertDeliveryMigration({ version: 1, digest: run.storage }, bytes);
  ensure(Buffer.from(bytes.toString()).equals(bytes));
  run.check();
  await client.query('SAVEPOINT before_delivery');
  await client.query(bytes.toString());
  const deny = async (sql: string, args: string[], code: string) => {
    await client.query('SAVEPOINT delivery_negative');
    try {
      await client.query(sql, args);
      throw Error('delivery constraint missing');
    } catch (error) {
      ensure((error as { code?: string }).code === code);
    }
    await client.query('ROLLBACK TO SAVEPOINT delivery_negative');
  };
  await deny(bytes.toString(), [], '42P07');
  const tables = [
    'engagement',
    'engagement_workload',
    'engagement_assignment',
    'engagement_baseline',
    'engagement_objective',
    'engagement_report',
    'engagement_entry',
    'engagement_effort',
    'engagement_transfer',
    'engagement_window',
    'engagement_decision',
    'engagement_operation',
  ];
  const rows = await client.query(
    `SELECT relname FROM pg_class WHERE relnamespace='customer_data'::regnamespace
 AND relname=ANY($1) AND relkind='r' AND relrowsecurity AND relforcerowsecurity AND relowner='turas_migrator'::regrole
 AND EXISTS (SELECT FROM pg_policy p WHERE p.polrelid=pg_class.oid AND p.polname='owned'
             AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL)
 AND NOT has_table_privilege('turas_service',oid,'SELECT,INSERT,UPDATE,DELETE')`,
    [tables],
  );
  ensure(rows.rowCount === tables.length);
  await deny(
    `INSERT INTO customer_data.engagement(workspace_id,customer_id,id,external_ref,title,kind,starts,zone,commercial,delivery)
 VALUES($1,$2,$3,'ref','Example','FDE',CURRENT_DATE,'UTC','sold','active')`,
    [randomUUID(), randomUUID(), randomUUID()],
    '42501',
  );
  if (run.operation === 'rollback') await client.query('ROLLBACK TO SAVEPOINT before_delivery');
  ensure(
    (
      await client.query("SELECT (to_regclass('customer_data.engagement') IS NULL)=$1 AS ok", [
        run.operation === 'rollback',
      ])
    ).rows[0].ok,
  );
  await client.query('SELECT request_key FROM knowledge.research_attempt LIMIT 0');
  run.check();
  return sha(bytes);
}

import type { Issuer, Writer } from '../../src/server/data-command.ts';
import { calendarDay, decideEntry, entryCommand } from '../../src/server/delivery-command.ts';
import { engagementList, type ListCandidate } from '../../src/server/delivery-list.ts';
import {
  completion,
  deliveryContext,
  effort,
  type ReviewedBasis,
} from '../../src/server/delivery-progress.ts';
import type { Access, Scope } from '../../src/server/view-directory.ts';
import type {
  EngagementDetail,
  EngagementSummary,
  Tile,
  ViewRequest,
  ViewResult,
} from '../../src/view/contracts.ts';

type Frame = ReviewedBasis &
  Pick<
    EngagementDetail,
    | 'title'
    | 'head'
    | 'team'
    | 'start'
    | 'target'
    | 'today'
    | 'goal'
    | 'day'
    | 'health'
    | 'blocker'
    | 'recovery'
  > & {
    role: 'Admin' | 'User' | 'Partner';
    reportId: string | null;
    lead: string;
    history: EngagementDetail['history'] | null;
    coverage: EngagementDetail['coverage'] | null;
    decision: string | null;
    decisionDay: string | null;
    champion: string | null;
    previous: Parameters<typeof reviewedDecision>[0]['previous'];
    returnedDay: string | null;
    priorActions: { day: string; action: string }[] | null;
    internal: boolean;
    canLog: boolean;
    commitment: number | null;
    summary: string | null;
    rule: 'equal' | 'weighted' | null;
    denominator: number;
    objectives:
      | {
          id: string;
          title: string;
          owner: string;
          due: string;
          weight: number | null;
          complete: boolean;
        }[]
      | null;
    entries:
      | (EngagementDetail['log'][number] & { kind: 'activity' | 'note'; own: boolean })[]
      | null;
    prior: { key: string; digest: string; effect: string } | null;
  };
function reviewedRecovery(frame: Frame) {
  if (!frame.day || !frame.recovery) return null;
  return [
    frame.recovery,
    reviewedDecision(frame),
    frame.returnedDay &&
      `Report returned for correction on ${frame.returnedDay}. Approval still pending.`,
    ...(frame.priorActions ?? []).map(
      ({ day, action }) => `Prior coverage · ${day} · ${action}. Completion unconfirmed.`,
    ),
  ]
    .filter(Boolean)
    .join(' · ');
}
function reviewedEffort(frame: Frame) {
  const { startPeriod: from, endPeriod, day } = frame;
  if (!day || !frame.reportId) return null;
  const through = day < endPeriod ? day : endPeriod;
  const work = frame.entries?.filter((entry) => entry.kind === 'activity') ?? [];
  const value = effort(work, from, through);
  return value && { from, through, minutes: value.period };
}

type Request =
  | { action: 'profileEngagements'; profile: string }
  | {
      action: 'explain';
      profile: string;
      skill: NonNullable<
        ReturnType<typeof import('../../src/server/run-session.ts').deliverySkill>
      >;
    }
  | Extract<
      ViewRequest,
      {
        action:
          | 'engagements'
          | 'engagement'
          | 'reviewTarget'
          | 'transfer'
          | 'outcome'
          | 'coverage'
          | 'report'
          | 'saveEntry'
          | 'rememberList';
      }
    >;

/** One session-local opaque selection for the isolated single-workload fixture.
 * Re-read after commit, including replay. Never acknowledge a tentative insert. */
export function deliveryReader(
  engagements: readonly string[],
  workload: string,
  scope: string,
  a: Issuer,
  audience: Access['audience'],
  writer: (destination: 'conversation' | 'profile') => Writer,
  transferred: readonly { engagement: string; workload: string; scope: string }[] = [],
  proof?: TransferProof,
) {
  const transfer = transferReader(a, workload, proof);
  // The pending capability stays in the authenticated reader, never in the model.
  let coverage:
    | { chat: string; selection: string; prepared: NonNullable<ReturnType<typeof prepareCoverage>> }
    | undefined;
  let pending: ReturnType<typeof prepareDeliveryReview> = null;
  let confirmed: { token: string; chat: string; key: string } | undefined;
  const reviews = [
    ...engagements.map((engagement) => ({ engagement, workload, scope })),
    ...transferred,
  ].map((item) => ({
    ...item,
    selection: randomUUID(),
    review: outcomeReader(a, item.workload),
  }));
  const choices = engagements.map((engagement) => ({ engagement, selection: randomUUID() }));
  // Only this server session retains list controls. Re-authorize before restoration.
  let position: Extract<ViewResult, { engagements: unknown }>['position'];
  return async (
    request: Request,
    tiles: readonly Tile[],
    resolve: (id: string) => Scope | null,
    send: (r: ViewResult) => void,
    signal: AbortSignal,
    bindEntry?: ReturnType<typeof import('./run-view.ts').runtimeReader>['bindEntry'],
  ) => {
    if (
      proof &&
      (audience !== 'internal' ||
        choices.length !== 1 ||
        choices[0].engagement !== proof.engagement ||
        !['engagements', 'engagement', 'transfer'].includes(request.action))
    )
      return;
    const tile = tiles.find((t) => {
      const s = resolve(t.selection);
      return (
        s?.customerId === a.customerId &&
        s.scope.id === scope &&
        (proof ? s.scope.revisionId === proof.scope : !s.deliveryOnly)
      );
    });
    const guard = () =>
      ensure(!signal.aborted && a.active && a.policy === 1 && Date.now() < a.expires);
    // A transfer can outlive its active-list entry. Restrict lookup to the
    // session roster and recheck reviewer assignment in the SQL transaction.
    if (request.action === 'reviewTarget' || request.action === 'outcome') {
      if (audience !== 'internal' || reviews.length > 100) return;
      const available = reviews.flatMap((item) => {
        const subject = tiles.find((candidate) => {
          const current = resolve(candidate.selection);
          return current?.customerId === a.customerId && current.scope.id === item.scope;
        });
        return subject ? [{ ...item, customer: subject.customer }] : [];
      });
      const transaction = writer('profile');
      if (request.action === 'outcome') {
        const target = available.find((item) => item.selection === request.selection);
        if (!target || !bindEntry) return;
        return target.review(request, target.engagement, transaction, bindEntry, guard, send);
      }
      return transaction(async (client) => {
        const matches: string[] = [];
        for (const target of available) {
          if (target.customer.toLowerCase() !== request.customer.toLowerCase()) continue;
          const { rows } = await client.query<{
            schedule: { title: string; today: string; windows: { due: string }[] } | null;
          }>('SELECT customer_data.review_schedule($1,$2,$3) AS schedule', [
            a.customerId,
            target.engagement,
            target.workload,
          ]);
          const schedule = rows[0].schedule;
          if (
            schedule &&
            schedule.title.toLowerCase() === request.title.toLowerCase() &&
            request.due <= schedule.today
          ) {
            for (const row of schedule.windows)
              if (row.due === request.due) matches.push(target.selection);
          }
        }
        guard();
        if (matches.length === 1) send({ status: 'complete', reviewTarget: matches[0] });
      }, guard);
    }
    // Completed engineering work has a distinct delivery-only tile.
    // Never use its old active-list selection to authorize a review.
    if (request.action === 'profileEngagements' && !tile && audience === 'internal') {
      const current =
        tiles.length === 1 && tiles[0].selection === request.profile
          ? resolve(request.profile)
          : null;
      if (!current?.deliveryOnly || current.customerId !== a.customerId || transferred.length > 100)
        return;
      return writer('profile')(async (client) => {
        const followUps = [];
        for (const target of transferred) {
          if (target.scope !== current.scope.id) continue;
          guard();
          const group = await reviewCalendar(
            client,
            a.customerId,
            target.engagement,
            target.workload,
          );
          if (!group?.reviews.length) continue;
          followUps.push({ profile: request.profile, ...group });
        }
        guard();
        if (
          followUps.length &&
          new Set(followUps.map((group) => group.title.toLowerCase())).size === followUps.length
        )
          send({ status: 'complete', engagements: [], followUps });
      }, guard);
    }
    if (!tile || ('profile' in request && request.profile !== tile.selection)) return;
    const write = writer(request.action === 'explain' ? 'conversation' : 'profile');
    const choice =
      'selection' in request
        ? choices.find((item) => item.selection === request.selection)
        : choices[0];
    if (!choice) return;
    const { engagement, selection } = choice;
    const raw = request.action === 'saveEntry' ? request.entry : null;
    const load = async (client: Client) => {
      guard();
      const result = await client.query<{ frame: Frame | null }>(
        'SELECT customer_data.delivery_frame($1,$2,$3,$4) AS frame',
        [a.customerId, engagement, workload, raw?.key ?? null],
      );
      return result.rows[0].frame;
    };
    const binding = {
      workspace: a.workspace,
      customer: a.customerId,
      engagement,
      workload,
      actor: a.actor,
      epoch: a.access,
    };
    if (request.action === 'transfer') {
      if (!bindEntry || audience !== 'internal') return;
      return transfer(request, engagement, write, bindEntry, guard, send);
    }
    if (request.action === 'coverage') {
      if (!bindEntry || audience !== 'internal') return;
      const { review, coverage: input } = request;
      const result = await write(async (client) => {
        const basis = await coverageBasis(client, a, engagement, workload, input.key);
        if (!basis) return 'unavailable';
        const { grant, state } = basis;
        const matches = state.eligible.filter(
          (candidate) => candidate.name.toLowerCase() === input.contact.toLowerCase(),
        );
        if (matches.length !== 1) return 'unavailable';
        const contact = matches[0];
        if (review.action === 'prepare') {
          const frame = await load(client);
          if (!frame) return 'unavailable';
          const prepared = prepareCoverage(
            grant,
            state,
            {
              key: input.key,
              expected: input.expected,
              contact: contact.revision,
              day: state.today,
              commitments: [{ day: input.day, action: input.commitment }],
            },
            Date.now(),
          );
          if (
            !prepared ||
            !(await bindEntry(client, review.chat, input.key, prepared.digest, 'prepare'))
          )
            return 'unavailable';
          const summary = [
            tile.customer,
            frame.title,
            'Replace current coverage with ' + contact.name + ' (' + contact.kind + ')',
            'Effective ' + state.today,
            input.day + ' · ' + input.commitment,
            'Audience: authorized delivery team',
          ].join(' · ');
          return { prepared, summary };
        }
        if (!coverage || coverage.chat !== review.chat || coverage.selection !== selection)
          return 'unavailable';
        const { prepared } = coverage;
        const { command } = prepared;
        if (
          (review.action === 'cancel' && state.prior !== null) ||
          review.token !== prepared.token ||
          input.key !== command.key ||
          input.expected !== command.expected ||
          contact.revision !== command.contact ||
          input.day !== command.commitments[0].day ||
          input.commitment !== command.commitments[0].action
        )
          return 'unavailable';
        const decision = confirmCoverage(
          grant,
          state,
          prepared,
          review.action === 'cancel' ? null : review.token,
          Date.now(),
        );
        if (decision.status === 'cancelled') return 'cancelled';
        if (decision.status !== 'apply' && decision.status !== 'committed') return 'unavailable';
        if (
          !(await bindEntry(
            client,
            review.chat,
            input.key,
            prepared.digest,
            decision.status === 'committed' ? 'replay' : 'confirm',
          ))
        )
          return 'unavailable';
        if (decision.status === 'committed') return 'committed';
        const { rows } = await client.query(
          'SELECT customer_data.change_coverage($1,$2,$3,$4,$5) AS effect',
          [a.customerId, engagement, workload, decision.command, decision.digest],
        );
        if (!rows[0].effect) throw Error('coverage unavailable');
        return 'committed';
      }, guard);
      guard();
      if (typeof result === 'object') {
        coverage = { chat: review.chat, selection, prepared: result.prepared };
        return send({
          status: 'complete',
          preview: {
            token: result.prepared.token,
            expires: result.prepared.until,
            summary: result.summary,
          },
        });
      }
      if (result === 'unavailable') return send({ status: result });
      return send({
        status: 'complete',
        general: result === 'cancelled' ? 'Change cancelled.' : 'Coverage updated.',
      });
    }
    if (request.action === 'report') {
      if (!bindEntry || audience !== 'internal') return;
      const { review, report } = request;
      const result = await write(async (client) => {
        const frame = await currentReport(client, a.customerId, engagement, workload, report.key);
        if (!frame) return 'unavailable';
        const { grant, decision } = resolveReport(frame, a, engagement, workload, report);
        if (decision.status === 'committed') {
          if (
            review.action !== 'confirm' ||
            confirmed?.token !== review.token ||
            confirmed.key !== report.key ||
            confirmed.chat !== review.chat ||
            !frame.prior ||
            !(await bindEntry(client, review.chat, report.key, frame.prior.digest, 'replay'))
          )
            return 'unavailable';
          return 'committed';
        }
        if (decision.status !== 'apply')
          return decision.status === 'conflict' ? 'conflict' : 'unavailable';
        const scope = {
          ...binding,
          chat: review.chat,
          action: report.action,
          audience: 'delivery' as const,
        };
        if (review.action === 'prepare') {
          const capability = prepareDeliveryReview(grant, scope, decision, Date.now());
          if (
            !capability ||
            !(await bindEntry(client, review.chat, report.key, decision.digest, 'prepare'))
          )
            return 'unavailable';
          const { token, expires } = capability.preview;
          const detail = await load(client);
          if (!detail) return 'unavailable';
          if (!frame.evidenceLabel) return 'unavailable';
          const facts = report.action === 'submit' ? report : reportView(frame).pending;
          if (!facts) return 'unavailable';
          const completed = detail.objectives
            ?.filter((o) => facts.complete.includes(o.id))
            .map((o) => o.title);
          if (!completed || completed.length !== facts.complete.length) return 'unavailable';
          const summary = [
            tile.customer,
            detail.title,
            report.action === 'submit' ? 'Submit for review' : report.decision,
            'Audience: authorized delivery team',
            frame.evidenceLabel,
            'Decision date: ' + report.day,
            facts.day,
            facts.health,
            facts.summary,
            facts.blocker,
            facts.recovery,
            facts.next,
            'Completed: ' + (completed.join(', ') || 'none'),
            report.action === 'review' ? report.reason : null,
          ]
            .filter(Boolean)
            .join(' · ');
          return { capability, preview: { token, expires, summary } };
        }
        const response = pending?.consume(
          grant,
          scope,
          { action: review.action, token: review.token },
          decision,
          Date.now(),
        );
        if (response === 'cancelled') return 'cancelled';
        if (
          response !== 'confirmed' ||
          !(await bindEntry(client, review.chat, report.key, decision.digest, 'confirm'))
        )
          return 'unavailable';
        confirmed = { token: review.token, chat: review.chat, key: report.key };
        const { rows } = await client.query(
          'SELECT customer_data.record_report($1,$2,$3,$4,$5) AS effect',
          [a.customerId, engagement, workload, decision.command, decision.digest],
        );
        if (!rows[0].effect) throw Error('report unavailable');
        return 'written';
      }, guard);
      guard();
      if (typeof result === 'object') {
        pending = result.capability;
        return send({ status: 'complete', preview: result.preview });
      }
      if (result === 'cancelled') return send({ status: 'complete', general: 'Change cancelled.' });
      if (result === 'unavailable' || result === 'conflict') return send({ status: result });
      return write(async (client) => {
        const frame = await currentReport(client, a.customerId, engagement, workload, report.key);
        if (
          !frame ||
          resolveReport(frame, a, engagement, workload, report).decision.status !== 'committed'
        )
          return;
        guard();
        send({
          status: 'complete',
          general:
            report.action === 'submit'
              ? 'Report submitted for review.'
              : report.decision === 'return'
                ? 'Report returned for correction.'
                : 'Report approved.',
        });
      }, guard);
    }
    const grant = (frame: Frame) => {
      const team = frame.internal && audience === 'internal';
      return {
        ...binding,
        role: frame.role,
        active: a.active,
        assigned: true,
        from: 0,
        until: a.expires,
        actions: [
          'read',
          ...(frame.canLog ? ['activity' as const] : []),
          ...(team ? ['note' as const] : []),
        ] as const,
        audiences: team ? (['delivery', 'team'] as const) : (['delivery'] as const),
      };
    };
    const decide = (frame: Frame) => {
      const cmd = entryCommand(raw, frame.start, frame.today);
      if (!cmd) return null;
      const decision = decideEntry(
        grant(frame),
        { ...binding, action: cmd.action, audience: cmd.action === 'note' ? 'team' : 'delivery' },
        Date.now(),
        cmd,
        frame.head,
        frame.prior,
      );
      return { cmd, decision };
    };
    if (raw) {
      const review = request.action === 'saveEntry' ? request.review : undefined;
      if (review && !bindEntry) return send({ status: 'unavailable' });
      const outcome = await write(async (client) => {
        const frame = await load(client);
        if (!frame) return 'unavailable';
        const choice = decide(frame);
        if (!choice) return 'invalid';
        const { cmd, decision } = choice;
        if (decision.status !== 'apply') {
          if (
            review &&
            decision.status === 'committed' &&
            (review.action !== 'confirm' ||
              confirmed?.token !== review.token ||
              confirmed.chat !== review.chat ||
              confirmed.key !== cmd.key)
          )
            return 'conflict';
          if (
            review &&
            decision.status === 'committed' &&
            (!frame.prior ||
              !(await bindEntry?.(client, review.chat, cmd.key, frame.prior.digest, 'replay')))
          )
            return 'unavailable';
          return decision.status;
        }
        if (review) {
          const scope = {
            ...binding,
            chat: review.chat,
            action: cmd.action,
            audience: cmd.action === 'note' ? ('team' as const) : ('delivery' as const),
          };
          const locked = { ...decision, command: cmd };
          if (review.action === 'prepare') {
            const capability = prepareDeliveryReview(grant(frame), scope, locked, Date.now());
            if (
              !capability ||
              !(await bindEntry?.(client, review.chat, cmd.key, decision.digest, 'prepare'))
            )
              return 'unavailable';
            const { token, expires } = capability.preview;
            const change =
              cmd.action === 'note'
                ? 'Team note: ' + cmd.text
                : [
                    cmd.day,
                    cmd.duration + ' min',
                    cmd.work,
                    cmd.diagnosis,
                    cmd.solution,
                    cmd.result,
                  ]
                    .filter(Boolean)
                    .join(' · ');
            return {
              capability,
              preview: {
                token,
                expires,
                summary: [tile.customer, frame.title, change].join(' · '),
              },
            };
          }
          const result = pending?.consume(
            grant(frame),
            scope,
            { action: review.action, token: review.token },
            locked,
            Date.now(),
          );
          if (result === 'cancelled') return 'cancelled';
          if (
            result !== 'confirmed' ||
            !(await bindEntry?.(client, review.chat, cmd.key, decision.digest, 'confirm'))
          )
            return 'unavailable';
          confirmed = { token: review.token, chat: review.chat, key: cmd.key };
        }
        const values =
          cmd.action === 'activity'
            ? [cmd.day, cmd.work, cmd.duration, cmd.diagnosis, cmd.solution, cmd.result]
            : [frame.today, cmd.text, null, null, null, null];
        const appended = await client.query(
          'SELECT customer_data.append_delivery($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) AS ok',
          [
            a.customerId,
            engagement,
            workload,
            cmd.key,
            cmd.expected,
            decision.digest,
            cmd.action,
            ...values,
          ],
        );
        if (review && !appended.rows[0].ok) throw Error('review not committed');
        return appended.rows[0].ok ? 'committed' : 'conflict';
      }, guard);
      guard();
      if (typeof outcome === 'object') {
        pending = outcome.capability;
        return send({ status: 'complete', preview: outcome.preview });
      }
      if (outcome === 'cancelled')
        return send({ status: 'complete', general: 'Change cancelled.' });
      if (outcome !== 'committed') return send({ status: outcome });
    }
    function describe(frame: Frame, token: string, subject: Tile) {
      const { team, title, day, health } = frame;
      const rule =
        frame.rule === 'weighted'
          ? { kind: frame.rule, denominator: frame.denominator }
          : frame.rule === 'equal'
            ? { kind: frame.rule }
            : null;
      const percent = completion(frame.objectives, rule)?.percent ?? null;
      const latest = frame.entries?.find(
        (row) => row.kind === 'activity' && (!day || row.day >= day),
      );
      const report = frame.summary ?? 'No approved report.';
      const summary: EngagementSummary = {
        selection: token,
        profile: subject.selection,
        customer: subject.customer,
        title,
        team,
        lead: frame.lead,
        health,
        percent,
        day: latest?.day ?? day,
        summary: latest?.work ?? report,
        assigned: true,
      };
      return { summary, report, percent };
    }
    await write(async (client) => {
      const list =
        request.action === 'engagements' ||
        request.action === 'rememberList' ||
        request.action === 'profileEngagements' ||
        request.action === 'explain';
      const projected: (ListCandidate & { row: EngagementSummary; source: Frame })[] = [];
      // Keep the per-engagement authorization and locks, with one round trip
      // for the server-owned list. Retain denied slots so selections cannot shift.
      // List summaries do not consume private handoff history. Detail and
      // conversational reads still resolve it under the same authorization.
      const details = !list || request.action === 'explain';
      const selected = list ? choices : [choice];
      guard();
      const { rows: frames } = await client.query<{ id: string; frame: Frame | null }>(
        `SELECT subject.id, customer_data.delivery_frame($1,subject.id,$3,$4,$5) AS frame
         FROM unnest($2::uuid[]) WITH ORDINALITY AS subject(id,ordinal)
         ORDER BY subject.ordinal`,
        [
          a.customerId,
          selected.map((item) => item.engagement),
          workload,
          raw?.key ?? null,
          details,
        ],
      );
      guard();
      ensure(frames.length === selected.length);
      for (const [index, item] of selected.entries()) {
        ensure(frames[index].id === item.engagement);
        const source = frames[index].frame;
        if (!source) continue;
        if (!details)
          ensure(
            source.coverage === null &&
              source.history === null &&
              source.previous === null &&
              source.returnedDay === null &&
              source.priorActions === null,
          );
        const { summary } = describe(source, item.selection, tile);
        projected.push({
          request: {
            ...binding,
            engagement: item.engagement,
            action: 'read' as const,
            audience: 'delivery' as const,
          },
          grant: { ...grant(source), engagement: item.engagement },
          row: summary,
          source,
        });
      }
      const visible = engagementList(
        projected,
        { search: '', team: 'All', tab: 'All', sort: 'date', direction: -1 },
        Date.now(),
      );
      const summaries = new Map(projected.map(({ row }) => [row.selection, row]));
      const rows = visible.rows.map((r) => {
        const item = summaries.get(r.selection);
        ensure(item);
        return item;
      });
      guard();
      if (request.action === 'explain') {
        // Questions are synthetic, exact and page-independent. No team notes,
        // operational plaintext or raw evidence enters model context.
        const match = projected.filter(
          (p) => rows.includes(p.row) && p.row.title === 'Release readiness',
        );
        if (match.length !== 1) return;
        const { row, source } = match[0];
        if (!source.reportId || !source.day || !source.summary) return;
        // Compare the same dated position on every page. Work after the
        // review is not evidence that the earlier report changed.
        const context = deliveryContext(source);
        const period = reviewedEffort(source);
        const logged = period?.minutes;
        const counts = completion(source.objectives, null);
        const answer = [
          row.customer + ' · ' + row.title + ' · ' + (row.health ?? 'Health unknown'),
          source.startPeriod + ' – ' + source.endPeriod,
          'Reviewed ' + source.day + ' · ' + source.summary,
          counts
            ? `${counts.completed} completed, ${counts.remaining} remaining.`
            : 'Objective counts unavailable.',
          row.percent === null
            ? 'Completion unavailable'
            : `${row.percent}% complete under the ${source.rule} rule.`,
          logged === undefined || source.commitment === null
            ? 'Effort unavailable.'
            : `Through ${period?.through}, ${logged} min logged against ${source.commitment} min committed. Effort does not establish completion.`,
          source.target ? `Target ${source.target}.` : 'Target unconfirmed.',
          context?.forecast ?? 'Forecast unconfirmed.',
          context?.source ?? 'Baseline proof unavailable.',
          context?.outcome,
          context?.test
            ? `Recovery test · ${context.test}. ${context.verified ? 'Customer verified.' : 'Independent recovery unverified.'}`
            : null,
          source.blocker,
          reviewedRecovery(source),
          source.goal,
          recoveryGuidance(request.skill, source.decision, context?.verified === true),
        ]
          .filter(Boolean)
          .join('\n');
        return send({
          status: 'complete',
          brief: { revision: source.reportId, observed: source.day, answer },
        });
      }
      if (request.action === 'profileEngagements') {
        if (rows.every((row) => row.profile === request.profile))
          send({ status: 'complete', engagements: rows });
        return;
      }
      if (list) {
        if (request.action === 'rememberList') {
          if (!rows.some((r) => r.selection === selection)) return send({ status: 'unavailable' });
          position = { ...request.state, selection };
        }
        if (!rows.some((r) => r.selection === position?.selection)) position = undefined;
        return send({ status: 'complete', engagements: rows, ...(position ? { position } : {}) });
      }
      const frame = projected[0]?.source;
      if (!frame || !rows.length || (raw && decide(frame)?.decision.status !== 'committed')) return;
      const reporting =
        audience === 'internal'
          ? await currentReport(client, a.customerId, engagement, workload, randomUUID())
          : null;
      guard();
      const reviews =
        reporting?.action === 'review'
          ? await reviewDatesFor(client, a.customerId, engagement, workload)
          : null;
      guard();
      const { head, start, target, today, goal, day, blocker } = frame;
      const recovery = reviewedRecovery(frame);
      const { summary, report } = describe(frame, selection, tile);
      const log: EngagementDetail['log'] = [];
      const notes: NonNullable<EngagementDetail['notes']> = [];
      const canNote = frame.internal && audience === 'internal';
      for (const row of frame.entries ?? []) {
        const author = row.own ? 'You' : 'Team member';
        if (row.kind === 'note') {
          if (canNote) notes.push({ id: row.id, day: row.day, author, text: row.work });
        } else
          log.push({
            id: row.id,
            day: row.day,
            author,
            minutes: row.minutes,
            work: row.work,
            diagnosis: row.diagnosis ?? '',
            solution: row.solution ?? '',
            result: row.result ?? '',
          });
      }
      const objectives =
        frame.objectives?.map(({ id, title, due, complete, owner }) => ({
          id,
          title,
          due,
          complete,
          owner,
        })) ?? null;
      send({
        status: 'complete',
        engagement: {
          ...summary,
          head,
          start,
          target,
          today,
          goal,
          report,
          commitment: frame.commitment,
          minutes: effort(log, start, today)?.lifetime ?? null,
          reportDay: day,
          history: frame.history ?? [],
          ...(reviews ? { reviews } : {}),
          ...(frame.coverage && audience === 'internal' ? { coverage: frame.coverage } : {}),
          ...(reporting ? { reporting: reportView(reporting) } : {}),
          reviewedEffort: reviewedEffort(frame),
          context: deliveryContext(frame),
          blocker,
          recovery,
          objectives,
          log,
          notes: canNote ? notes : null,
          canNote,
          canLog: frame.canLog,
        },
        ...(raw ? { receipt: raw.key } : {}),
      });
    }, guard);
  };
}

// Map only known categories to the private supervisor. Never forward SQL or row values.
async function reportStage<T>(code: number, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof RehearsalFailure) throw error;
    const state = (error as { code?: string })?.code;
    const label =
      typeof state !== 'string'
        ? code
        : state === '42702'
          ? 167
          : state.startsWith('23')
            ? 163
            : state === '42501'
              ? 164
              : state.startsWith('22')
                ? 165
                : state.startsWith('42')
                  ? 162
                  : state.startsWith('P0')
                    ? 166
                    : code;
    throw new RehearsalFailure(label);
  }
}

/** Exercise review on an independent engagement. The published baseline is immutable. */
export async function inspectReports(
  transact: (
    reviewer: boolean,
    input: unknown,
  ) => Promise<{ status: string; head?: string; effect?: string; published?: string | null }>,
  basis: {
    head: string;
    baseline: string;
    evidence: string;
    published: string | null;
    complete: string[];
    customerVerified: boolean;
  },
) {
  const proposal = {
    action: 'submit',
    key: randomUUID(),
    expected: basis.head,
    baseline: basis.baseline,
    day: '2026-02-03',
    evidence: [basis.evidence],
    complete: basis.complete,
    summary: basis.customerVerified ? 'Operator demonstrated rollback' : 'Approval drill pending',
    health: basis.customerVerified ? 'On Track' : 'Blocked',
    recovery: basis.customerVerified ? 'verified' : 'workaround',
    blocker: basis.customerVerified
      ? 'Release restored after interruption'
      : 'Orders still on hold',
    next: basis.customerVerified
      ? 'Kai owns rollback. Sponsor deferred rollout pending a repeat observation on 2026-03-04.'
      : 'Rin to verify reconciliation. Sponsor retained the hold pending independent fallback evidence on 2026-03-05.',
  };
  const submitted = await reportStage(153, () => transact(false, proposal));
  ensure(
    submitted.status === 'committed' &&
      submitted.effect &&
      submitted.head &&
      submitted.published === basis.published,
  );
  const review = {
    action: 'review',
    key: randomUUID(),
    expected: submitted.head,
    revision: submitted.effect,
    day: proposal.day,
    evidence: proposal.evidence,
    baseline: basis.baseline,
    decision: 'approve',
    reason: basis.customerVerified
      ? 'Independent rollback matches the agreed test.'
      : 'Workaround confirmed. Recovery remains open.',
  };
  if ((await reportStage(156, () => transact(false, review))).status !== 'unavailable')
    throw new RehearsalFailure(156);
  const [a, b] = await reportStage(154, async () => {
    const [left, right] = await Promise.allSettled([
      transact(true, review),
      transact(true, { ...review, key: randomUUID() }),
    ]);
    if (left.status === 'rejected') throw left.reason;
    if (right.status === 'rejected') throw right.reason;
    return [left.value, right.value] as const;
  });
  const winner = a.status === 'committed' ? a : b;
  ensure(
    winner.effect &&
      winner.effect === winner.published &&
      [a.status, b.status].sort().join(',') === 'committed,conflict',
  );
  if (basis.customerVerified) return;
  // The reviewer disputes an exception. Neither the submission nor the
  // return can replace the approved workaround, even on a lost response.
  const disputed = await transact(false, {
    ...proposal,
    key: randomUUID(),
    expected: winner.head,
    recovery: 'exception',
    summary: 'Requested deferral of independent verification',
    day: '2026-12-20',
  });
  ensure(disputed.status === 'committed' && disputed.published === winner.published);
  const correction = {
    ...review,
    key: randomUUID(),
    revision: disputed.effect,
    expected: disputed.head,
    decision: 'return',
    reason: 'Record who owns fallback before requesting an exception.',
    day: '2026-12-21',
  };
  const returned = await transact(true, correction);
  ensure(returned.status === 'committed' && returned.published === winner.published);
  // A corrected submission stays pending for the separately authenticated browser reviewer.
  const second = await transact(false, {
    ...proposal,
    key: randomUUID(),
    expected: returned.head,
    summary: 'Fallback remains available',
    day: '2026-12-22',
  });
  ensure(second.status === 'committed' && second.published === winner.published);
  const historical = await transact(true, correction);
  ensure(
    historical.status === 'committed' &&
      historical.effect === returned.effect &&
      historical.head === second.head &&
      historical.published === winner.published,
  );
  const stale = await transact(true, { ...correction, key: randomUUID(), decision: 'approve' });
  ensure(stale.status === 'conflict' && stale.head === second.head);
}

import { decideReport, reportCommand, type Submission } from '../../src/server/delivery-review.ts';

type ReportBasis = {
  scope: Parameters<typeof decideReport>[2]['scope'];
  evidenceLabel: string;
  customerVerified: boolean;
  head: string;
  published: string | null;
  day: string;
  start: string;
  evidence: string;
  baseline: string;
  role: 'Admin' | 'User';
  action: 'submit' | 'review';
  objectives: string[];
  pending:
    | (Pick<Submission, 'revision' | 'author' | 'health' | 'recovery' | 'day' | 'evidence'> & {
        facts: { summary: string; blocker: string; recovery: string; complete: string[] };
      })
    | null;
  prior: { key: string; digest: string; effect: string } | null;
};
function resolveReport(
  frame: ReportBasis,
  person: Issuer,
  engagement: string,
  workload: string,
  cmd: unknown,
) {
  const scope = {
    workspace: person.workspace,
    customer: person.customerId,
    engagement,
    workload,
    epoch: person.access,
  };
  const grant = {
    ...scope,
    actor: person.actor,
    active: person.active,
    assigned: true,
    from: 0,
    until: person.expires,
    role: frame.role,
    actions: [frame.action],
    audiences: ['delivery'],
  } as const;
  const decision = decideReport(
    grant,
    cmd,
    {
      ...frame,
      reviewer: person.actor,
      customerVerified: frame.customerVerified,
      evidence: [frame.evidence],
      revision: frame.pending?.revision ?? frame.head,
      pending: frame.pending && {
        ...scope,
        ...frame.pending,
        baseline: frame.baseline,
        head: frame.head,
      },
    },
    Date.now(),
  );
  return { scope, grant, decision };
}

async function currentReport(
  client: Client,
  customer: string,
  engagement: string,
  workload: string,
  key: string,
) {
  const { rows } = await client.query<{ basis: ReportBasis | null }>(
    'SELECT customer_data.report_basis($1,$2,$3,$4) AS basis',
    [customer, engagement, workload, key],
  );
  return rows[0].basis;
}

function reportView(frame: ReportBasis) {
  const p = frame.pending;
  return {
    action: frame.action,
    baseline: frame.baseline,
    evidence: frame.evidence,
    pending: p && {
      revision: p.revision,
      day: p.day,
      health: p.health ?? 'Unknown',
      recovery: p.recovery,
      summary: p.facts.summary,
      blocker: p.facts.blocker,
      next: p.facts.recovery,
      complete: p.facts.complete,
    },
  };
}
type ReportTransaction = <T>(person: Issuer, work: (client: Client) => Promise<T>) => Promise<T>;

import { prepareDeliveryReview } from '../../src/server/delivery-command.ts';
export async function exerciseReports(
  engagement: string,
  workload: string,
  author: Issuer,
  reviewer: Issuer,
  transaction: ReportTransaction,
  verified = false,
  shared = false,
) {
  const load = async (client: Client, key: string) => {
    const { rows } = await client.query<{ basis: ReportBasis | null }>(
      'SELECT customer_data.report_basis($1,$2,$3,$4) AS basis',
      [author.customerId, engagement, workload, key],
    );
    if (!rows[0].basis) throw new RehearsalFailure(161);
    return rows[0].basis;
  };
  const basis = await reportStage(152, () =>
    transaction(author, (client) => load(client, randomUUID())),
  );
  // Exercise the database boundary even when a caller skips the typed service.
  await transaction(author, async (client) => {
    ensure(
      basis.customerVerified === verified &&
        basis.action === 'submit' &&
        basis.objectives.length >= 2,
    );
    const valid = {
      action: 'submit',
      expected: basis.head,
      baseline: basis.baseline,
      day: basis.day,
      evidence: [basis.evidence],
      health: 'Blocked',
      complete: basis.objectives.slice(0, 2),
      summary: 'Drill pending',
      blocker: 'Recovery unproven',
      recovery: 'open',
      next: 'Schedule exercise',
    };
    for (const change of [
      { recovery: 'verified', day: verified ? '2026-01-30' : basis.day },
      { health: null },
      { summary: { internal: 'Restricted' } },
      { blocker: '   ' },
      { next: 'x'.repeat(751) },
      { author: author.actor },
      { complete: [basis.objectives[0], basis.objectives[0]] },
      { evidence: [randomUUID()] },
    ]) {
      const command = { ...valid, ...change, key: randomUUID() };
      const { rows } = await client.query(
        'SELECT customer_data.record_report($1,$2,$3,$4,$5) AS effect',
        [author.customerId, engagement, workload, command, '0'.repeat(64)],
      );
      ensure(rows[0].effect === null);
    }
  });
  await inspectReports(
    async (review, input) => {
      const person = review ? reviewer : author;
      const cmd = reportCommand(input);
      if (!cmd) throw new RehearsalFailure(160);
      const chat = randomUUID();
      type Review = NonNullable<ReturnType<typeof prepareDeliveryReview>>;
      const transact = (approval?: { review: Review; reply: unknown }) =>
        transaction(person, async (client) => {
          const frame = await load(client, cmd.key);
          const { scope, grant, decision } = resolveReport(
            frame,
            person,
            engagement,
            workload,
            cmd,
          );
          if (decision.status !== 'apply')
            return { ...decision, head: frame.head, published: frame.published };
          const binding = {
            ...scope,
            actor: person.actor,
            chat,
            action: cmd.action,
            audience: 'delivery' as const,
          };
          if (!approval) {
            const review = prepareDeliveryReview(grant, binding, decision, Date.now());
            ensure(review);
            return { status: 'confirm' as const, review };
          }
          ensure(
            approval.review.consume(grant, binding, approval.reply, decision, Date.now()) ===
              'confirmed',
          );
          const { rows } = await client.query(
            'SELECT customer_data.record_report($1,$2,$3,$4,$5) AS effect',
            [person.customerId, engagement, workload, decision.command, decision.digest],
          );
          if (!rows[0].effect) throw new RehearsalFailure(159);
          return { status: 'written' as const };
        });
      const prepared = await transact();
      if (prepared.status !== 'confirm') return prepared;
      // The synthetic reviewer explicitly confirms the displayed proposal.
      // No automatic approval in the reader or the write transaction.
      const { review: pending } = prepared;
      ensure(pending.preview.engagement === engagement && pending.preview.command.key === cmd.key);
      const response = await transact({
        review: pending,
        reply: { action: 'confirm', token: pending.preview.token },
      });
      if (response.status !== 'written') return response;
      // Model a lost reply. Resolve against a fresh authenticated transaction.
      const replay = await reportStage(155, transact);
      if (replay.status !== 'committed') throw new RehearsalFailure(155);
      return replay;
    },
    { ...basis, complete: basis.objectives.slice(0, 2) },
  );
  if (verified)
    await transaction(reviewer, async (client) => {
      const { rows } = await client.query(
        'SELECT customer_data.delivery_frame($1,$2,$3,NULL) AS frame',
        [reviewer.customerId, engagement, workload],
      );
      const frame = rows[0].frame;
      ensure(
        frame?.verified === true &&
          frame.health === 'On Track' &&
          frame.history.length === (shared ? 2 : 1) &&
          frame.history[0].current &&
          frame.objectives.length === (shared ? 5 : 2) &&
          frame.objectives.filter((o: { complete: boolean }) => o.complete).length === 2,
      );
    });
}

import {
  confirmCoverage,
  prepareCoverage,
  recoveryGuidance,
  reviewedDecision,
} from '../../src/server/delivery-continuity.ts';

async function coverageBasis(
  client: Client,
  lead: Issuer,
  engagement: string,
  workload: string,
  key: string,
) {
  type Basis = Omit<Parameters<typeof prepareCoverage>[1], 'eligible'> & {
    role: 'Admin' | 'User';
    eligible: readonly { revision: string; kind: 'TAM' | 'account contact'; name: string }[];
  };
  const args = [lead.customerId, engagement, workload, key];
  const { rows } = await client.query<{ basis: Basis }>(
    'SELECT customer_data.coverage_basis($1,$2,$3,$4) AS basis',
    args,
  );
  const stored = rows[0].basis;
  if (!stored) return null;
  ensure(stored.lead === lead.actor && stored.epoch === lead.access);
  const scope = { workspace: lead.workspace, customer: lead.customerId, engagement, workload };
  const grant = {
    ...scope,
    actor: lead.actor,
    role: stored.role,
    epoch: lead.access,
    assigned: true,
    active: lead.active,
    from: 0,
    until: lead.expires,
    actions: ['coverage'] as const,
    audiences: ['delivery'] as const,
  };
  return { grant, state: { ...stored, ...scope } };
}

/** Use a fresh authorized transaction for confirmation, reconciliation and the former contact. */
export async function exerciseCoverage(
  engagement: string,
  logEngagement: string,
  workload: string,
  lead: Issuer,
  former: Issuer,
  successor: Issuer,
  contact: string,
  transaction: ReportTransaction,
) {
  const key = randomUUID();
  const args = [lead.customerId, engagement, workload, key];
  const visible = () =>
    transaction(
      former,
      async (client) =>
        (
          await client.query(
            'SELECT customer_data.delivery_frame($1,$2,$3,$4) IS NOT NULL AS ok',
            args,
          )
        ).rows[0].ok,
    );
  ensure(await visible());
  await transaction(lead, async (client) => {
    const read = async (target: string) =>
      (
        await client.query('SELECT customer_data.delivery_frame($1,$2,$3,NULL) AS frame', [
          lead.customerId,
          logEngagement,
          target,
        ])
      ).rows[0].frame;
    const frame = await read(workload);
    ensure(frame.internal && (await read(randomUUID())) === null);
    for (const [category, day, body, minutes, detail] of [
      ['activity', frame.today, 'Bad duration', 1441, null],
      ['note', '2000-01-01', 'Backdated', null, null],
      ['note', frame.today, ' ', null, null],
      ['note', frame.today, 'Note', 1, null],
      ['note', frame.today, 'Note', null, 'Unexpected'],
    ]) {
      const result = await client.query(
        `SELECT customer_data.append_delivery($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,NULL) AS ok`,
        [
          lead.customerId,
          logEngagement,
          workload,
          randomUUID(),
          frame.head,
          '0'.repeat(64),
          category,
          day,
          body,
          minutes,
          detail,
        ],
      );
      ensure(result.rows[0].ok === false);
    }
    ensure((await read(workload)).head === frame.head);
  });
  async function current(client: Client) {
    const basis = await coverageBasis(client, lead, engagement, workload, key);
    ensure(basis);
    return basis;
  }
  const proposal = await transaction(lead, async (client) => {
    const { grant, state } = await current(client);
    const planned = prepareCoverage(
      grant,
      state,
      {
        key,
        expected: state.head,
        contact,
        day: state.today,
        commitments: [{ day: state.today, action: 'Confirm the next recovery drill' }],
      },
      Date.now(),
    );
    ensure(
      planned && confirmCoverage(grant, state, planned, null, Date.now()).status === 'cancelled',
    );
    ensure(
      confirmCoverage(grant, state, planned, planned.token, Date.now()).status === 'unavailable',
    );
    // A caller bypassing the wire parser cannot store a backdated or
    // unscoped commitment through the database routine.
    for (const item of [
      { day: '2000-01-01', action: 'Past' },
      { day: state.today, action: ' ' },
      { day: state.today, action: 'Unexpected owner', owner: former.actor },
      { day: '2027-02-29', action: 'Impossible date' },
    ]) {
      const bad = { ...planned.command, key: randomUUID(), commitments: [item] };
      const { rows } = await client.query(
        'SELECT customer_data.change_coverage($1,$2,$3,$4,$5) AS effect',
        [lead.customerId, engagement, workload, bad, planned.digest],
      );
      ensure(rows[0].effect === null);
    }
    for (const id of [undefined, null, 'invalid']) {
      const { rows } = await client.query(
        'SELECT customer_data.change_coverage($1,$2,$3,$4,$5) AS effect',
        [lead.customerId, engagement, workload, { ...planned.command, key: id }, planned.digest],
      );
      ensure(rows[0].effect === null);
    }
    const fresh = prepareCoverage(grant, state, planned.command, Date.now());
    ensure(fresh && fresh.token !== planned.token);
    return fresh;
  });
  const apply = () =>
    transaction(lead, async (client) => {
      const { grant, state } = await current(client);
      const decision = confirmCoverage(grant, state, proposal, proposal.token, Date.now());
      if (decision.status === 'committed') return decision.effect;
      ensure(decision.status === 'apply' && decision.retire !== null);
      const { rows } = await client.query(
        'SELECT customer_data.change_coverage($1,$2,$3,$4,$5) AS effect',
        [lead.customerId, engagement, workload, decision.command, decision.digest],
      );
      ensure(rows[0].effect);
      return rows[0].effect;
    });
  const effect = await apply();
  ensure(effect === (await apply()) && !(await visible()));
  // The receiving operator gets the authorized report and the dated handoff
  // on a fresh connection, without relying on notes or a former session.
  await transaction(successor, async (client) => {
    const { rows } = await client.query(
      'SELECT customer_data.delivery_frame($1,$2,$3,NULL) AS frame',
      args.slice(0, 3),
    );
    const frame = rows[0].frame;
    ensure(
      frame?.coverage?.kind === 'account contact' &&
        frame.coverage.own === true &&
        frame.coverage.commitments.length === 1 &&
        frame.coverage.commitments[0].day === frame.today &&
        frame.coverage.commitments[0].action === 'Confirm the next recovery drill' &&
        frame.blocker === 'Orders still on hold' &&
        frame.recovery.includes('Rin to verify') &&
        frame.decision === null &&
        reviewedRecovery(frame)?.includes('Procurement lead as reported on 2026-02-02') &&
        reviewedRecovery(frame)?.includes(
          'Prior coverage · 2026-02-04 · Check the approval backlog',
        ) &&
        reviewedRecovery(frame)?.includes('returned for correction on 2026-12-21') &&
        !reviewedRecovery(frame)?.includes('Record who owns fallback') &&
        !frame.verified &&
        frame.summary === 'Approval drill pending' &&
        !frame.internal,
    );
  });
  await transaction(lead, async (client) => {
    const { state } = await current(client);
    const original = state.eligible.find((entry) => entry.revision !== contact);
    ensure(original && state.previous === contact);
    // A current head and another eligible contact cannot revive a consumed key.
    const reuse = { ...proposal.command, expected: state.head, contact: original.revision };
    const { rows } = await client.query(
      'SELECT customer_data.change_coverage($1,$2,$3,$4,$5) AS effect',
      [lead.customerId, engagement, workload, reuse, proposal.digest],
    );
    ensure(rows[0].effect === null && (await current(client)).state.head === state.head);
  });
}

import {
  eligibleOutcomes,
  recordOutcome,
  reviewedOutcome,
  windowState,
} from '../../src/server/delivery-windows.ts';

async function reviewCalendar(
  client: Client,
  customer: string,
  engagement: string,
  workload: string,
) {
  const { rows } = await client.query<{
    schedule: {
      title: string;
      today: string;
      windows: (Parameters<typeof eligibleOutcomes>[0][number] & { days: 30 | 90 })[];
    } | null;
  }>('SELECT customer_data.review_schedule($1,$2,$3) AS schedule', [
    customer,
    engagement,
    workload,
  ]);
  const schedule = rows[0].schedule;
  if (!schedule) return null;
  const result: NonNullable<EngagementDetail['reviews']> = [];
  for (const item of schedule.windows) {
    const state = windowState(item.due, schedule.today, item.replaced, item.reviewed);
    if (state !== 'superseded')
      result.push({
        days: item.days,
        due: item.due,
        state,
        outcome: state === 'reviewed' ? item.outcome : null,
      });
  }
  return { title: schedule.title, reviews: result };
}
async function reviewDatesFor(...args: Parameters<typeof reviewCalendar>) {
  return (await reviewCalendar(...args))?.reviews ?? null;
}

/** Use a reviewed post-transfer observation. An earlier handoff or a due
 * notification alone cannot demonstrate continued independent operation. */
export async function exerciseOutcomes(
  window: string,
  workload: string,
  proof: string,
  early: string,
  reviewer: Issuer,
  owner: Issuer,
  transaction: ReportTransaction,
  open: (engagement: string) => ReturnType<typeof import('./view-store.ts').viewStore>,
) {
  type Basis = OutcomeBasis;
  const key = randomUUID();
  const customer = reviewer.customerId;
  async function load(client: Client, source: string, k: string) {
    return reportStage(
      158,
      async () =>
        (
          await client.query<{ basis: Basis | null }>(
            'SELECT customer_data.window_basis($1,$2,$3,$4,$5) AS basis',
            [customer, workload, window, k, source],
          )
        ).rows[0].basis,
    );
  }
  ensure(await transaction(owner, async (client) => (await load(client, proof, key)) === null));
  const frame = await transaction(reviewer, async (client) => {
    ensure((await load(client, early, key)) === null);
    return load(client, proof, key);
  });
  ensure(
    frame &&
      frame.owner === owner.actor &&
      frame.reviewer === reviewer.actor &&
      frame.due === '2026-03-04' &&
      frame.replaced === '2026-03-19',
  );
  // A missed dispatch or a lost source must not shrink the population.
  const engagement = frame.engagement;
  const population = (actor: Issuer, scope = workload) =>
    transaction(actor, async (client) => {
      const result = await client.query<{
        schedule: { today: string; windows: Parameters<typeof eligibleOutcomes>[0] } | null;
      }>('SELECT customer_data.review_schedule($1,$2,$3) AS schedule', [
        customer,
        engagement,
        scope,
      ]);
      const schedule = result.rows[0].schedule;
      return schedule && eligibleOutcomes(schedule.windows, schedule.today);
    });
  ensure((await population(owner)) === null);
  ensure((await population(reviewer, randomUUID())) === null);
  const dates = await transaction(reviewer, (client) =>
    reviewDatesFor(client, customer, engagement, workload),
  );
  ensure(
    dates?.length === 3 &&
      dates.every((item) => item.state === 'overdue' && item.outcome === null) &&
      dates.map((row) => row.days).join(',') === '30,30,90' &&
      dates[0].due === '2026-03-04',
  );
  ensure(
    await transaction(
      owner,
      async (client) => (await reviewDatesFor(client, customer, engagement, workload)) === null,
    ),
  );
  const initial = await population(reviewer);
  ensure(initial && initial.eligible === 3 && initial.overdue === 3 && initial.independent === 0);
  const request = {
    expected: frame.head,
    baseline: frame.baseline,
    evidence: proof,
    observed: {
      usage: 3,
      quality: 98,
      minutes: 60,
      costCents: 1000,
      independent: false,
      fallback: false,
      assistance: 1,
    },
    corrective: {
      owner: owner.actor,
      day: frame.today,
      action: 'Repeat recovery without assistance',
    },
  };
  function authority(locked: Basis) {
    return {
      ...locked,
      actor: reviewer.actor,
      epoch: reviewer.access,
      active: reviewer.active,
      assigned: true,
      from: 0,
      until: reviewer.expires,
      actions: ['outcome'] as const,
      audiences: ['delivery'] as const,
    };
  }
  async function commit(
    k: string,
    input: typeof request,
    answer: 'confirm' | 'cancel' = 'confirm',
  ) {
    const chat = randomUUID();
    const binding = {
      workspace: reviewer.workspace,
      customer,
      engagement,
      workload,
      actor: reviewer.actor,
      epoch: reviewer.access,
      chat,
      action: 'outcome' as const,
      audience: 'delivery' as const,
    };
    const resolve = async (client: Client) => {
      const basis = await load(client, proof, k);
      ensure(basis);
      const locked = { ...basis, workspace: reviewer.workspace, customer, workload };
      const grant = authority(locked);
      return { grant, result: recordOutcome(grant, locked, k, input, basis.prior, Date.now()) };
    };
    const prepared = await transaction(reviewer, resolve);
    if (prepared.result.status !== 'apply') return prepared.result;
    const review = prepareDeliveryReview(prepared.grant, binding, prepared.result, Date.now());
    ensure(review && review.preview.command.key === k && review.preview.engagement === engagement);
    // The synthetic reviewer answers the exact preview. Reopen current
    // evidence and authority after the decision, before any database write.
    return transaction(reviewer, async (client) => {
      const { grant, result } = await resolve(client);
      if (result.status !== 'apply') return result;
      const status = review.consume(
        grant,
        binding,
        { action: answer, token: review.preview.token },
        result,
        Date.now(),
      );
      if (status !== 'confirmed') return { status } as const;
      ensure(result.decision.outcome === 'corrective' && result.reassessment.due === frame?.due);
      const persist = async (decision: unknown) =>
        (
          await client.query(
            'SELECT customer_data.record_outcome($1,$2,$3,$4,$5,$6,$7,$8,$9) AS id',
            [
              customer,
              workload,
              window,
              k,
              input.expected,
              proof,
              input.baseline,
              decision,
              result.digest,
            ],
          )
        ).rows[0].id;
      const effect = await persist(result.decision);
      ensure(typeof effect === 'string');
      // Bypass the application replay path. The identical SQL receipt is
      // reusable, but copying its digest cannot authorize changed content.
      ensure((await persist(result.decision)) === effect);
      ensure(
        (await persist({
          ...result.decision,
          corrective: { ...input.corrective, action: 'Different action' },
        })) === null,
      );
      return { status: 'committed', effect } as const;
    });
  }
  // The reviewer cannot convert an assisted run to independent operation.
  const contradiction = {
    ...request,
    observed: { ...request.observed, assistance: 0, independent: true },
  };
  ensure((await commit(randomUUID(), contradiction)).status === 'unavailable');
  ensure((await commit(key, request, 'cancel')).status === 'cancelled');
  const original = await commit(key, request);
  ensure(original.status === 'committed');
  const replay = await commit(key, request);
  ensure(replay.status === 'committed' && replay.effect === original.effect);
  ensure((await commit(randomUUID(), request)).status === 'conflict');
  // A malformed correction must neither retire the active decision nor
  // create a receipt, even with access to the underlying SQL routine.
  await transaction(reviewer, async (client) => {
    for (const change of [
      { action: '  ' },
      { action: { internal: true } },
      { extra: true },
      { day: 'infinity' },
      { day: '2027-02-29' },
      { action: ' '.repeat(750) + 'a' },
    ]) {
      const decision = {
        outcome: 'corrective',
        observed: request.observed,
        corrective: { ...request.corrective, ...change },
      };
      const k = randomUUID();
      const { rows } = await client.query(
        'SELECT customer_data.record_outcome($1,$2,$3,$4,$5,$6,$7,$8,$9) AS id',
        [
          customer,
          workload,
          window,
          k,
          original.effect,
          proof,
          request.baseline,
          decision,
          '0'.repeat(64),
        ],
      );
      const check = await load(client, proof, k);
      ensure(rows[0].id === null && check?.head === original.effect && check.prior === null);
    }
  });
  // The completed engagement is absent from the active list. Resolve the
  // authorized calendar and use the real session-bound turn store for retry.
  const read = open(engagement);
  const run = async (change: ViewRequest): Promise<ViewResult> => {
    const messages: ViewResult[] = [];
    await read(change, (r) => messages.push(r), AbortSignal.timeout(9000));
    ensure(messages.length === 1);
    return messages[0];
  };
  const inquiry = {
    version: 1,
    action: 'reviewTarget',
    customer: 'Alder',
    title: 'Engineering recovery',
    due: frame.due,
  } as const;
  ensure((await run({ ...inquiry, customer: 'Elsewhere' })).status === 'unavailable');
  const target = await run(inquiry);
  ensure('reviewTarget' in target);
  const chat = randomUUID(),
    intent = randomUUID();
  const draft: OutcomeRequest = {
    version: 1,
    action: 'outcome',
    selection: target.reviewTarget,
    outcome: {
      key: intent,
      due: frame.due,
      evidence: proof,
      followUp: { day: frame.today, action: 'Repeat and reconcile recovery without assistance' },
    },
    review: { action: 'prepare', chat },
  };
  const trial = await run(draft);
  ensure(
    'preview' in trial &&
      trial.preview.summary.includes(frame.due) &&
      trial.preview.summary.includes('Observed 2026-03-05 · Verified 2026-03-05') &&
      trial.preview.summary.includes(proof),
  );
  const cancel = await run({
    ...draft,
    review: { chat, action: 'cancel', token: trial.preview.token },
  });
  ensure('general' in cancel && cancel.general === 'Change cancelled.');
  const second = await run(draft);
  ensure('preview' in second);
  const approval = {
    ...draft,
    review: { chat, action: 'confirm' as const, token: second.preview.token },
  };
  const changed = await run({
    ...approval,
    outcome: { ...approval.outcome, followUp: { day: frame.today, action: 'Changed' } },
  });
  ensure(changed.status === 'unavailable');
  for (const _ of [1, 2]) {
    const response = await run(approval);
    ensure('general' in response && response.general === 'Corrective action recorded.');
  }
  const corrected = await transaction(
    reviewer,
    async (client) => (await load(client, proof, intent))?.prior,
  );
  ensure(corrected && corrected.effect !== original.effect);
  const latest = await transaction(reviewer, (client) => load(client, proof, randomUUID()));
  ensure(frame.current === null && latest?.head === corrected.effect && latest.due === frame.due);
  const scope = { ...latest, workspace: reviewer.workspace, customer, workload };
  const counts = await population(reviewer);
  ensure(counts && counts.eligible === 3 && counts.overdue === 2 && counts.independent === 0);
  // Reopen the detail projection after the lost chat acknowledgement.
  // The due day identifies the window in both channels, not the proof date.
  const reopened = await transaction(reviewer, (client) =>
    reviewDatesFor(client, customer, engagement, workload),
  );
  const matches = reopened?.filter((item) => item.due === frame.due);
  ensure(
    matches?.length === 1 && matches[0].state === 'reviewed' && matches[0].outcome === 'corrective',
  );
  const directory = await run({ version: 1, action: 'directory' });
  ensure('items' in directory);
  const engineering = directory.items.filter((item) => item.label === 'Alder Engineering');
  ensure(engineering.length === 1);
  const profile = await run({
    version: 1,
    action: 'profile',
    selection: engineering[0].selection,
    tab: 'Engagements',
    period: { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' },
  });
  ensure(
    'engagements' in profile &&
      profile.engagements.length === 0 &&
      profile.followUps?.length === 1 &&
      profile.followUps[0].title === inquiry.title &&
      profile.followUps[0].profile === engineering[0].selection &&
      isDeepStrictEqual(profile.followUps[0].reviews, reopened),
  );
  const link = reviewedOutcome(authority(scope), scope, Date.now());
  ensure(
    link?.decision === corrected.effect &&
      link.window === window &&
      link.due === frame.due &&
      link.evidence === proof &&
      link.baseline === frame.baseline &&
      link.outcome === 'corrective',
  );
}

type OutcomeBasis = Parameters<typeof reviewedOutcome>[1] & {
  observedDay: string;
  verifiedDay: string;
  title: string;
  role: 'Admin' | 'User';
  prior: Parameters<typeof recordOutcome>[4];
};
type OutcomeRequest = Extract<ViewRequest, { action: 'outcome' }>;
type BindReview = ReturnType<typeof import('./run-view.ts').runtimeReader>['bindEntry'];

/** Resolve only the assigned reviewer's calendar. Keep the revision and owner
 * server-side and check the same source again on confirmation and readback. */
function outcomeReader(person: Issuer, workload: string) {
  let pending: ReturnType<typeof prepareDeliveryReview> = null;
  let committed: { token: string; chat: string; key: string; expected: string } | undefined;
  return async (
    request: OutcomeRequest,
    engagement: string,
    write: Writer,
    bind: BindReview,
    guard: () => void,
    send: (result: ViewResult) => void,
  ) => {
    const { review, outcome } = request;
    const { due, key, evidence, followUp } = outcome;
    const customer = person.customerId;
    const binding = {
      workspace: person.workspace,
      customer,
      engagement,
      workload,
      actor: person.actor,
      epoch: person.access,
      chat: review.chat,
      action: 'outcome',
      audience: 'delivery',
    } as const;
    async function resolve(client: Client, expected?: string) {
      guard();
      const { rows } = await client.query<{
        schedule: { windows: { window: string; due: string }[] } | null;
      }>('SELECT customer_data.review_schedule($1,$2,$3) AS schedule', [
        customer,
        engagement,
        workload,
      ]);
      const matches = rows[0].schedule?.windows.filter((row) => row.due === due);
      if (matches?.length !== 1) return null;
      const window = matches[0].window;
      const basis = (
        await client.query<{ basis: OutcomeBasis | null }>(
          'SELECT customer_data.window_basis($1,$2,$3,$4,$5) AS basis',
          [customer, workload, window, key, evidence],
        )
      ).rows[0].basis;
      if (
        !basis ||
        basis.engagement !== engagement ||
        basis.window !== window ||
        basis.due !== due ||
        basis.reviewer !== person.actor ||
        basis.epoch !== person.access ||
        !calendarDay(basis.observedDay) ||
        !calendarDay(basis.verifiedDay) ||
        basis.observedDay < due ||
        basis.verifiedDay < basis.observedDay ||
        basis.verifiedDay > basis.today ||
        basis.proof !== evidence
      )
        return null;
      const locked = { ...basis, workspace: person.workspace, customer, workload };
      const grant = {
        ...locked,
        actor: person.actor,
        active: person.active,
        assigned: true,
        from: 0,
        until: person.expires,
        actions: ['outcome'] as const,
        audiences: ['delivery'] as const,
      };
      const input = {
        expected: expected ?? basis.head,
        baseline: basis.baseline,
        evidence,
        observed: basis.measured,
        corrective: followUp ? { ...followUp, owner: basis.owner } : null,
      };
      const result = recordOutcome(grant, locked, key, input, basis.prior, Date.now());
      return { grant, result, locked, input };
    }
    const answer = await write(async (client) => {
      const replay =
        review.action === 'confirm' &&
        committed?.token === review.token &&
        committed.chat === review.chat &&
        committed.key === key;
      const expected =
        review.action === 'prepare'
          ? undefined
          : replay
            ? committed?.expected
            : pending?.preview.command.expected;
      if (review.action !== 'prepare' && !expected) return null;
      const state = await resolve(client, expected);
      if (!state) return null;
      const { result, grant, locked, input } = state;
      if (result.status === 'committed') {
        if (
          !replay ||
          !locked.prior ||
          !(await bind(client, review.chat, key, locked.prior.digest, 'replay'))
        )
          return null;
        return { effect: result.effect, expected: input.expected };
      }
      if (result.status !== 'apply' || replay) return null;
      if (review.action === 'prepare') {
        const capability = prepareDeliveryReview(grant, binding, result, Date.now());
        if (!capability || !(await bind(client, review.chat, key, result.digest, 'prepare')))
          return null;
        // Post-transfer reviews can outlive the active engagement list.
        // Use the title returned by the same locked reviewer projection.
        const m = locked.measured;
        const summary = [
          locked.title + ' · Delivery audience · Review due ' + due,
          'Baseline ' + locked.baseline + ' · Evidence ' + evidence,
          'Observed ' + locked.observedDay + ' · Verified ' + locked.verifiedDay,
          'Use ' +
            m.usage +
            ' · Quality ' +
            m.quality +
            '% · ' +
            m.minutes +
            ' minutes · ' +
            m.costCents +
            ' cents',
          'Independent ' +
            m.independent +
            ' · Fallback ' +
            m.fallback +
            ' · Assistance ' +
            m.assistance,
          followUp
            ? 'Corrective action for ' +
              locked.owner +
              ' by ' +
              followUp.day +
              ' · ' +
              followUp.action
            : 'Record independent operation',
        ].join('\n');
        return { capability, summary };
      }
      const accepted = pending?.consume(
        grant,
        binding,
        { action: review.action, token: review.token },
        result,
        Date.now(),
      );
      if (accepted === 'cancelled') return 'cancelled';
      if (
        accepted !== 'confirmed' ||
        !(await bind(client, review.chat, key, result.digest, 'confirm'))
      )
        return null;
      guard();
      const effect = (
        await client.query<{ id: string | null }>(
          'SELECT customer_data.record_outcome($1,$2,$3,$4,$5,$6,$7,$8,$9) AS id',
          [
            customer,
            workload,
            locked.window,
            key,
            input.expected,
            evidence,
            input.baseline,
            result.decision,
            result.digest,
          ],
        )
      ).rows[0].id;
      if (!effect) throw Error('review unavailable');
      return { effect, expected: input.expected };
    }, guard);
    guard();
    if (!answer) return send({ status: 'unavailable' });
    if (answer === 'cancelled') return send({ status: 'complete', general: 'Change cancelled.' });
    if ('capability' in answer && answer.capability) {
      pending = answer.capability;
      const { token, expires } = pending.preview;
      return send({ status: 'complete', preview: { token, expires, summary: answer.summary } });
    }
    if (review.action !== 'confirm' || !answer.expected) return;
    committed = { token: review.token, chat: review.chat, key, expected: answer.expected };
    await write(async (client) => {
      const current = await resolve(client, answer.expected);
      if (
        current?.result.status !== 'committed' ||
        current.result.effect !== answer.effect ||
        current.locked.current?.decision !== answer.effect ||
        !reviewedOutcome(current.grant, current.locked, Date.now()) ||
        !current.locked.prior ||
        !(await bind(client, review.chat, key, current.locked.prior.digest, 'replay'))
      )
        return;
      guard();
      send({
        status: 'complete',
        general: followUp ? 'Corrective action recorded.' : 'Independent operation recorded.',
      });
    }, guard);
  };
}

import { advanceHandoff } from '../../src/server/delivery-handoff.ts';

// Issued only by the synthetic fixture after the independently observed
// recovery. These references are never accepted from a browser request.
type TransferProof = {
  recorder: string;
  receiver: string;
  reviewer: string;
  engagement: string;
  evidence: string;
  operator: string;
  scope: string;
  team: string;
  runbook: string;
  support: string;
  drill: NonNullable<Parameters<typeof advanceHandoff>[5]['drill']>;
};
type TransferBasis = {
  head: string;
  title: string;
  zone: string;
  day: string;
  role: 'Admin' | 'User';
  actor: string;
  epoch: number;
  baseline: string;
  test: string;
  handoff: string;
  operator: string;
  receiver: string;
  reviewer: string;
  proof: string;
  scope: string;
  team: string;
  lead: string;
  operatorIdentity: string;
  leadIdentity: string;
  mode: Parameters<typeof advanceHandoff>[1]['deliveryMode'];
  locator: string;
  exercised: string;
  accepted: string;
  validFrom: string;
  validTo: string | null;
  owner: string;
  contact: string;
  transfer: string | null;
  prior: { digest: string; effect: string; expected: string } | null;
};
function transferReader(person: Issuer, workload: string, proof?: TransferProof) {
  let pending: ReturnType<typeof prepareDeliveryReview> = null;
  let committed:
    | { chat: string; token: string; key: string; expected: string; digest: string }
    | undefined;
  return async (
    request: Extract<ViewRequest, { action: 'transfer' }>,
    engagement: string,
    write: Writer,
    bind: BindReview,
    guard: () => void,
    send: (result: ViewResult) => void,
  ) => {
    if (!proof || proof.engagement !== engagement) return;
    const {
      review,
      transfer: { key, expected },
    } = request;
    const customer = person.customerId;
    async function read(client: Client) {
      const { rows } = await client.query<{ basis: TransferBasis | null }>(
        'SELECT customer_data.transfer_basis($1,$2,$3,$4) AS basis',
        [customer, engagement, workload, key],
      );
      const row = rows[0].basis;
      guard();
      return row &&
        row.actor === person.actor &&
        row.epoch === person.access &&
        row.actor === proof?.recorder &&
        row.receiver === proof.receiver &&
        row.reviewer === proof.reviewer &&
        row.scope === proof.scope &&
        row.team === proof.team &&
        row.operator === proof.operator &&
        row.proof === proof.evidence
        ? row
        : null;
    }
    const result = await write(async (client) => {
      const row = await read(client);
      if (!row) return null;
      if (row.transfer || row.prior) {
        if (
          review.action !== 'confirm' ||
          !committed ||
          committed.token !== review.token ||
          committed.key !== key ||
          committed.chat !== review.chat ||
          committed.expected !== expected ||
          row.prior?.expected !== expected ||
          row.prior.digest !== committed.digest ||
          row.transfer !== row.prior.effect ||
          !(await bind(client, review.chat, key, committed.digest, 'replay'))
        )
          return null;
        return 'replay';
      }
      const now = Date.now();
      const scope = {
        workspace: person.workspace,
        customer,
        engagement,
        workload,
        epoch: row.epoch,
      };
      const binding = {
        ...scope,
        actor: person.actor,
        chat: review.chat,
        action: 'transfer',
        audience: 'delivery',
      } as const;
      const grant = {
        ...binding,
        role: row.role,
        active: person.active,
        assigned: true,
        from: 0,
        until: person.expires,
        actions: ['transfer'],
        audiences: ['delivery'],
      } as const;
      const instant = (s: string) => new Date(s).toISOString();
      const exercise = {
        type: 'handoff',
        scopeRevisionId: row.scope,
        deliveryMode: row.mode,
        deliveryLeadId: row.lead,
        operatorId: row.operator,
        acceptanceTest: row.test,
        deliveryState: 'complete',
        acceptedAt: instant(row.accepted),
        acceptedBy: row.operator,
        exerciseKind: 'recovery',
        performerId: row.operator,
        exercisedAt: instant(row.exercised),
        result: 'passed',
        fdeIntervention: false,
        riskNotes: null,
        nextReviewAt: null,
        proof: { evidenceRevisionId: row.proof, locator: row.locator },
      };
      const common = {
        deliveryMode: row.mode,
        deliveryLead: row.lead,
        team: row.team,
        scope: row.scope,
        track: 'engineering' as const,
        baseline: row.baseline,
      };
      const decision = advanceHandoff(
        grant,
        {
          ...scope,
          ...common,
          head: row.head,
          stage: 'accepted',
          operator: row.operator,
          recorder: row.actor,
          receiver: row.receiver,
          reviewer: row.reviewer,
          transferLead: row.actor,
          acceptedBy: row.receiver,
          acceptanceTest: row.test,
          zone: row.zone,
          proof: row.proof,
          demonstrator: row.actor,
          verifier: row.reviewer,
        },
        'transfer',
        expected,
        exercise,
        {
          ...common,
          operator: {
            revisionId: row.operator,
            teamId: row.team,
            role: 'operator',
            validFrom: instant(row.validFrom),
            validTo: row.validTo ? instant(row.validTo) : null,
          },
          leadIdentity: row.leadIdentity,
          operatorIdentity: row.operatorIdentity,
          test: row.test,
          acceptedBaseline: row.baseline,
          runbook: proof.runbook,
          support: proof.support,
          accessVerified: true,
          controlsVerified: true,
          evidence: row.proof,
          drill: proof.drill,
          risksReviewed: true,
          operatorAcknowledged: true,
          owner: row.owner,
          exceptions: [],
          asOf: new Date(now).toISOString(),
        },
        now,
        key,
      );
      if (decision.status !== 'apply') return null;
      const command = {
        ...decision.command,
        handoff: row.handoff,
        contact: row.contact,
        day: row.day,
      };
      const digest = sha(JSON.stringify(command));
      const change = { status: 'apply' as const, command, digest };
      if (review.action === 'prepare') {
        const capability = prepareDeliveryReview(grant, binding, change, now);
        if (!capability || !(await bind(client, review.chat, key, digest, 'prepare'))) return null;
        const summary = [
          row.title + ' · Delivery audience · Transfer responsibility to ' + row.operator,
          'Accepted handoff ' + row.handoff + ' · Baseline ' + row.baseline,
          row.test + ' · Exercised ' + exercise.exercisedAt + ' · Accepted ' + exercise.acceptedAt,
          'Evidence ' + row.proof + ' · Verified by ' + row.reviewer + ' · No open exceptions',
          'Runbook ' + proof.runbook + ' · Support ' + proof.support,
          'Follow-up contact ' + row.contact + ' · Reviews ' + decision.dates.join(' and '),
        ].join('\n');
        return { capability, summary };
      }
      const reply = pending?.consume(
        grant,
        binding,
        { action: review.action, token: review.token },
        change,
        now,
      );
      if (reply === 'cancelled') return 'cancelled';
      if (reply !== 'confirmed' || !(await bind(client, review.chat, key, digest, 'confirm')))
        return null;
      const { rows } = await client.query(
        'SELECT customer_data.record_transfer($1,$2,$3,$4,$5,$6) AS effect',
        [customer, engagement, workload, key, row, digest],
      );
      const confirmed = await read(client);
      if (
        !rows[0].effect ||
        confirmed?.transfer !== rows[0].effect ||
        confirmed?.prior?.digest !== digest
      )
        throw Error('unconfirmed transfer');
      return { digest };
    }, guard);
    guard();
    if (!result) return send({ status: 'unavailable' });
    if (result === 'cancelled') return send({ status: 'complete', general: 'Change cancelled.' });
    if (typeof result === 'object' && result.capability) {
      pending = result.capability;
      const { token, expires } = pending.preview;
      return send({ status: 'complete', preview: { token, expires, summary: result.summary } });
    }
    if (typeof result === 'object' && result.digest && review.action === 'confirm')
      committed = { chat: review.chat, key, expected, token: review.token, digest: result.digest };
    send({ status: 'complete', general: 'Transfer recorded.' });
  };
}
