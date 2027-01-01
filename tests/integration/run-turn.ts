import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ViewResult } from '../../src/view/contracts.ts';
import { requireCondition as ensure } from './run.ts';
import { runOracle } from './run-oracle.ts';
import { matchingEvidence } from './view-scope.ts';
import { period, type viewStore } from './view-store.ts';

/** Compare the observed manifest and successful load events independently of model wording. */
export function verifySkills(
  index: number,
  discovered: readonly { name: string; owner: string }[],
  loads: unknown,
  expansion = false,
  delivery = false,
) {
  const names = [
    'customer-maturity-journey',
    'customer-posture',
    ...(delivery ? ['engagement-health-and-risk', 'execution-explanation'] : []),
    ...(expansion ? ['product-expansion'] : []),
    ...(delivery ? ['tam-support-guidance'] : []),
  ];
  ensure(!delivery || expansion);
  ensure(Number.isInteger(index) && index >= 0 && index < runOracle.triggers.length);
  ensure(
    isDeepStrictEqual(
      discovered.toSorted((a, b) => a.name.localeCompare(b.name)),
      names.map((name) => ({ name, owner: 'Turi' })),
    ),
  );
  const expected = runOracle.triggers[index][1].map((name) => ({
    tool: 'eve__skill',
    name,
    loaded: true,
  }));
  ensure(isDeepStrictEqual(loads, expected));
}

/** M01 checks legacy claims then first live proof. M02–08 remove a mandatory component. */
export function verifyMaturity(profile: unknown, conversation: unknown) {
  const stages = [
    [null, 1],
    [1, null],
    [2, 1],
    [3, 2],
    [4, 3],
    [5, 4],
    [6, 3],
    [7, 6],
  ];
  ensure(isDeepStrictEqual(profile, stages) && isDeepStrictEqual(conversation, stages));
}

/** Freeze the B01 and C01 facts as well as equality across all three read paths. */
export function verifyAnswer(
  track: 'engineering' | 'procurement',
  profile: ViewResult,
  script: ViewResult,
  runtime: ViewResult,
  accepted = false,
) {
  ensure(matchingEvidence(profile, script) && matchingEvidence(profile, runtime));
  if (track === 'engineering') {
    ensure('delivery' in runtime && runtime.delivery.length === 1);
    const [fact] = runtime.delivery;
    ensure(
      fact.status === runOracle.engineering.status &&
        fact.proofNeeded === runOracle.engineering.proofNeeded &&
        Number.isFinite(Date.parse(fact.observedAt)),
    );
    return;
  }
  ensure('profile' in runtime && runtime.profile);
  const { operators, measures, milestones } = runtime.profile;
  const expected = runOracle.procurement;
  ensure(operators.includes(expected.operator));
  for (const [name, unit, values] of [
    ['Elapsed per approval', 'days', expected.elapsedDays],
    ['Reviewer effort', 'minutes', expected.reviewerMinutes],
  ] as const) {
    ensure(
      measures.some(
        (m) =>
          m.definition === name &&
          m.unit === unit &&
          m.baseline === String(values[0]) &&
          m.observed === String(values[1]),
      ),
    );
  }
  for (const code of accepted ? expected.after : expected.before)
    ensure(milestones.some((m) => m.code === code && m.result !== 'passed'));
  const recovery = milestones.find((m) => m.code === 'S2.recovery');
  ensure(recovery && (recovery.result === 'passed') === accepted);
  if (accepted) ensure(recovery.proof.length === expected.recoveryProofCount);
}

/** Independently compare the profile, the original script and the isolated
 * skill path in each phase of the admitted browser rehearsal. */
export async function inspectRuntime(read: ReturnType<typeof viewStore>, accepted: boolean) {
  const call = async (request: Parameters<typeof read>[0]) => {
    const replies: ViewResult[] = [];
    await read(request, (r) => replies.push(r), AbortSignal.timeout(5000));
    ensure(replies.length === 1);
    return replies[0];
  };
  const directory = await call({ version: 1, action: 'directory' });
  ensure('items' in directory && directory.items.length === 2);
  const checks = await Promise.allSettled(
    directory.items.map(async ({ label, selection }) => {
      const engineering = label === 'Alder Engineering';
      ensure(engineering || label === 'Alder Procurement');
      const profile = await call({
        version: 1,
        action: 'profile',
        period,
        tab: 'Maturity',
        selection,
      });
      const text = engineering
        ? 'What about Alder Engineering?'
        : 'What changed for Alder Procurement, who runs it and what proof is missing?';
      const script = await call({
        version: 1,
        action: 'turn',
        turn: randomUUID(),
        chat: randomUUID(),
        text,
      });
      const chat = randomUUID();
      const ask = (text: string) =>
        call({ version: 2, action: 'start', turn: randomUUID(), chat, text });
      verifyAnswer(
        engineering ? 'engineering' : 'procurement',
        profile,
        script,
        await ask(text),
        accepted,
      );
      ensure(matchingEvidence(profile, await ask('What proof is still missing?')));
      ensure((await ask('Compare Alder with Birch?')).status === 'unavailable');
      ensure('general' in (await ask('What is a rollback?')));
      ensure((await ask('What proof is still missing?')).status === 'needs_detail');
    }),
  );
  for (const check of checks) if (check.status === 'rejected') throw check.reason;
}
