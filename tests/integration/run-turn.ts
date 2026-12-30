import { isDeepStrictEqual } from 'node:util';
import type { ViewResult } from '../../src/view/contracts.ts';
import { requireCondition as ensure } from './run.ts';
import { runOracle } from './run-oracle.ts';
import { matchingEvidence } from './view-scope.ts';

/** Compare the observed manifest and successful load events independently of model wording. */
export function verifySkills(
  index: number,
  discovered: readonly { name: string; owner: string }[],
  loads: unknown,
) {
  const names = ['customer-maturity-journey', 'customer-posture'];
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
