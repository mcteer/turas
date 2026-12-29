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
  const page = await call({ version: 1, action: 'directory' });
  ensure('items' in page && page.items.length === 2 && !page.cursor);
  for (const { label, selection } of page.items) {
    const result = await call({
      version: 1,
      action: 'profile',
      period,
      tab: 'Maturity',
      selection,
    });
    ensure(result.status === 'complete');
    const engineering = label === 'Alder Engineering';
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
