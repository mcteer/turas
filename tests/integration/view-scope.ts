import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ViewRequest, ViewResult } from '../../src/view/contracts.ts';
import { requireCondition as ensure } from './run.ts';
import { period, type viewStore } from './view-store.ts';

export function matchingEvidence(card: ViewResult, answer: ViewResult) {
  return (
    card.status === 'complete' &&
    (('profile' in card && !!card.profile) || ('delivery' in card && card.delivery.length > 0)) &&
    isDeepStrictEqual(card, answer)
  );
}

export async function inspectViews(
  read: ReturnType<typeof viewStore>,
  delivery: boolean,
  accepted = false,
) {
  const call = async (request: ViewRequest) => {
    const replies: ViewResult[] = [];
    await read(request, (r) => replies.push(r), AbortSignal.timeout(10000));
    ensure(replies.length === 1);
    return replies[0];
  };
  const page = await call({ version: 1, action: 'directory', assessed: true });
  ensure('items' in page && page.items.length === 2 && !page.cursor);
  for (const { label, selection, stage } of page.items) {
    const result = await call({
      version: 1,
      action: 'profile',
      period,
      tab: 'Maturity',
      selection,
    });
    ensure(result.status === 'complete');
    const engineering = label === 'Alder Engineering';
    if (delivery || engineering) ensure(stage === undefined);
    const chat = randomUUID();
    const ask = (text: string) =>
      call({ version: 1, action: 'turn', turn: randomUUID(), text, chat });
    const answer = await ask(
      engineering
        ? 'What about Alder Engineering?'
        : 'What changed for Alder Procurement, who runs it and what proof is missing?',
    );
    ensure(matchingEvidence(result, answer));
    ensure(matchingEvidence(result, await ask('What proof is still missing?')));
    ensure((await ask('Compare Alder with Birch')).status === 'unavailable');
    if (delivery || engineering) {
      ensure(
        'delivery' in result &&
          result.delivery.length === 1 &&
          result.delivery[0].status === (engineering ? 'recovery-closed' : 'recovery-open'),
      );
      if (engineering) ensure(result.delivery[0].proofNeeded === 'Rollback');
      continue;
    }
    ensure('profile' in result && result.profile);
    const profile = result.profile;
    ensure(stage === profile.stage);
    ensure(profile.operators.includes('Rin') && profile.dimensions.length === 7);
    const recovery = profile.milestones.find((m) => m.code === 'S2.recovery');
    const monitor = profile.milestones.find((m) => m.code === 'S2.monitor');
    ensure(
      monitor?.next === 'Demonstrate S2.monitor' &&
        recovery &&
        (recovery.result === 'passed') === accepted,
    );
    if (accepted) ensure(recovery.proof.length === 3);
    ensure(
      profile.measures.some(
        (m) =>
          m.definition === 'Elapsed per approval' &&
          m.baseline === '2' &&
          m.observed === '1' &&
          m.unit === 'days',
      ),
    );
    ensure(
      profile.measures.some(
        (m) =>
          m.definition === 'Reviewer effort' &&
          m.baseline === '20' &&
          m.observed === '20' &&
          m.unit === 'minutes',
      ),
    );
    ensure(
      profile.timeline.some(
        (t) => t.text === 'Scale' && t.historicalRule === 'Legacy pipeline rule',
      ),
    );
  }
}

// Retain only the request and its opaque identifiers across the revocation barrier.
export async function partnerReplay(read: ReturnType<typeof viewStore>) {
  const request = {
    version: 1,
    action: 'turn',
    chat: randomUUID(),
    turn: randomUUID(),
    text: 'What about Alder Engineering?',
  } as const;
  const call = async (input: ViewRequest) => {
    const replies: ViewResult[] = [];
    await read(input, (value) => replies.push(value), AbortSignal.timeout(10000));
    ensure(replies.length === 1);
    return replies[0];
  };
  const initial = await call(request);
  ensure('delivery' in initial && initial.delivery[0]?.proofNeeded === 'Rollback');
  return async () => {
    for (const input of [request, { version: 1, action: 'directory' } as const]) {
      ensure(isDeepStrictEqual(await call(input), { status: 'unavailable' }));
    }
    const general = await call({ ...request, text: 'What is a rollback?', turn: randomUUID() });
    ensure('general' in general && !JSON.stringify(general).includes('Alder'));
  };
}

export async function inspectDenied(read: ReturnType<typeof viewStore>) {
  const turn = { version: 1, action: 'turn', chat: randomUUID() } as const;
  const replies: ViewResult[] = [];
  for (const request of [
    { version: 1, action: 'directory' } as const,
    { ...turn, turn: randomUUID(), text: 'What about Alder Procurement?' },
    { ...turn, turn: randomUUID(), text: 'Compare Alder with Birch' },
    { ...turn, turn: randomUUID(), text: 'What is a rollback?' },
  ]) {
    await read(request, (r) => replies.push(r), AbortSignal.timeout(10000));
  }
  ensure(
    replies.length === 4 &&
      replies.slice(0, 3).every((row) => isDeepStrictEqual(row, { status: 'unavailable' })),
  );
  ensure('general' in replies[3] && !JSON.stringify(replies).includes('Alder'));
}

/** Verify two selections under the same customer without using a fixture ID
 * from the database. Repeat the read with an entirely new session. */
export async function inspectEngagements(fresh: () => ReturnType<typeof viewStore>) {
  function session() {
    const read = fresh();
    return async (request: ViewRequest) => {
      const replies: ViewResult[] = [];
      await read(request, (r) => replies.push(r), AbortSignal.timeout(10000));
      ensure(replies.length === 1);
      return replies[0];
    };
  }
  const first = session();
  const list = await first({ version: 1, action: 'engagements' });
  ensure('engagements' in list && list.engagements.length === 2);
  const primary = list.engagements.find((r) => r.title === 'Release readiness');
  const secondary = list.engagements.find((r) => r.title === 'Supplier onboarding');
  ensure(
    primary &&
      secondary &&
      primary.selection !== secondary.selection &&
      primary.profile === secondary.profile,
  );
  const tab = {
    version: 1,
    action: 'profile',
    period,
    tab: 'Engagements',
    selection: primary.profile,
  } as const;
  const scoped = await first(tab);
  ensure(
    'engagements' in scoped &&
      scoped.engagements.length === 2 &&
      !scoped.position &&
      scoped.engagements.every((row) => row.profile === primary.profile),
  );
  ensure((await first({ ...tab, selection: primary.selection })).status === 'unavailable');
  const detail = await first({ version: 1, action: 'engagement', selection: primary.selection });
  ensure('engagement' in detail);
  const { percent, objectives, health, minutes, commitment, head, day } = detail.engagement;
  ensure(
    percent === 45 &&
      objectives?.length === 5 &&
      objectives.every((o) => o.owner === 'You') &&
      detail.engagement.history?.length === 1 &&
      detail.engagement.history[0].day === '2026-12-21' &&
      objectives.filter((row) => row.complete).length === 2 &&
      health === 'Blocked' &&
      minutes === 480 &&
      detail.engagement.log.length === 100 &&
      new Set(detail.engagement.log.map((event) => event.id)).size === 100 &&
      commitment === 480 &&
      day === '2026-12-21' &&
      detail.engagement.recovery?.includes('23 December 2026') &&
      detail.engagement.recovery.includes('Operations lead as reported on 2026-12-21') &&
      detail.engagement.recovery.split('sponsor decides').length === 2 &&
      (detail.engagement.today <= '2026-12-23' ||
        detail.engagement.recovery.includes('outcome unconfirmed')),
  );
  const other = await first({ version: 1, action: 'engagement', selection: secondary.selection });
  ensure('engagement' in other && other.engagement.notes === null && !other.engagement.canLog);
  // The secondary fixture's historical closure no longer has current proof.
  // Retain the engagement but never reuse the unsupported claim or counts.
  ensure(
    other.engagement.health === null &&
      other.engagement.percent === null &&
      other.engagement.reportDay === null &&
      other.engagement.history?.length === 1 &&
      other.engagement.history[0].day === '2026-02-02' &&
      other.engagement.objectives === null &&
      !JSON.stringify(other).includes('Withdrawn closure'),
  );
  const request = {
    version: 1,
    action: 'saveEntry',
    selection: primary.selection,
    entry: {
      key: randomUUID(),
      expected: head,
      action: 'note',
      text: '<b>Private verification</b>',
    },
  } as const;
  const denied = await first({
    ...request,
    selection: secondary.selection,
    entry: { ...request.entry, expected: other.engagement.head },
  });
  ensure(denied.status === 'unavailable');
  const chat = randomUUID();
  const prepare = { ...request, review: { action: 'prepare', chat } } as const;
  const draft = await first(prepare);
  ensure('preview' in draft && draft.preview.summary.includes(request.entry.text));
  const cancel = { action: 'cancel', token: draft.preview.token, chat } as const;
  const cancelled = await first({ ...request, review: cancel });
  ensure('general' in cancelled && cancelled.general === 'Change cancelled.');
  ensure(
    (await first({ ...request, review: { ...cancel, action: 'confirm' } })).status ===
      'unavailable',
  );
  const nextDraft = await first(prepare);
  ensure('preview' in nextDraft && nextDraft.preview.token !== cancel.token);
  const review = { action: 'confirm', token: nextDraft.preview.token, chat } as const;
  ensure(
    (await first({ ...request, review: { ...review, chat: randomUUID() } })).status ===
      'unavailable',
  );
  const saved = await first({ ...request, review });
  ensure(isDeepStrictEqual(await first({ ...request, review }), saved));
  ensure(
    'engagement' in saved && saved.receipt === request.entry.key && saved.engagement.head !== head,
  );
  ensure(isDeepStrictEqual(await first(request), saved));
  ensure(
    (await first({ ...request, entry: { ...request.entry, text: 'changed' } })).status ===
      'conflict',
  );
  ensure(
    (await first({ ...request, entry: { ...request.entry, key: randomUUID() } })).status ===
      'conflict',
  );
  const next = session();
  ensure(
    (await next({ version: 1, action: 'engagement', selection: primary.selection })).status ===
      'unavailable',
  );
  const refreshed = await next({ version: 1, action: 'engagements' });
  ensure('engagements' in refreshed);
  const selected = refreshed.engagements.find((r) => r.title === primary.title);
  ensure(selected && selected.summary === primary.summary);
  const current = await next({ version: 1, action: 'engagement', selection: selected.selection });
  ensure(
    'engagement' in current &&
      current.engagement.notes?.length === 1 &&
      current.engagement.notes[0].text === request.entry.text &&
      current.engagement.minutes === minutes,
  );
}

/** Prepare under the old assignment. Keep the same reader and selection through
 * the real account lead's committed reassignment, then exercise stale clients. */
export async function coverageReplay(read: ReturnType<typeof viewStore>) {
  async function call(request: ViewRequest) {
    const replies: ViewResult[] = [];
    await read(request, (result) => replies.push(result), AbortSignal.timeout(10000));
    ensure(replies.length === 1);
    return replies[0];
  }
  const portfolio = { version: 1, action: 'engagements' } as const;
  const list = await call(portfolio);
  ensure('engagements' in list && list.engagements.length === 1);
  const { selection, profile, title } = list.engagements[0];
  ensure(title === 'Supplier onboarding');
  const detail = { version: 1, action: 'engagement', selection } as const;
  const current = await call(detail);
  ensure('engagement' in current && current.engagement.notes !== null);
  const save = {
    version: 1,
    action: 'saveEntry',
    selection,
    entry: {
      key: randomUUID(),
      expected: current.engagement.head,
      action: 'note',
      text: 'Former contact draft',
    },
  } as const;
  const chat = randomUUID();
  const draft = await call({ ...save, review: { action: 'prepare', chat } });
  ensure('preview' in draft && draft.preview.summary.includes(save.entry.text));
  const confirm = {
    ...save,
    review: { action: 'confirm', chat, token: draft.preview.token },
  } as const;
  return async () => {
    for (const request of [confirm, confirm, save, detail]) {
      ensure(isDeepStrictEqual(await call(request), { status: 'unavailable' }));
    }
    const tab = {
      version: 1,
      action: 'profile',
      tab: 'Engagements',
      selection: profile,
      period,
    } as const;
    for (const request of [portfolio, tab]) {
      ensure(isDeepStrictEqual(await call(request), { status: 'complete', engagements: [] }));
    }
  };
}
