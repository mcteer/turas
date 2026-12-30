import { isDeepStrictEqual } from 'node:util';
import { requireCondition as ensure } from './run.ts';

type Pins = { migration: string; input: string; target: string };

/** Check sanitized run-v1 observations only after independent admission of the
 * isolated database and artifact pins. This never grants a database session. */
export function verifyRuntimeStorage(alias: 'rollback' | 'a' | 'b', pins: Pins, observed: unknown) {
  const { migration, input, target } = pins;
  ensure(
    [migration, input, target].every((v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)),
  );
  const binding = { version: 'run-v1', alias, migration, input, target };
  if (alias === 'rollback') {
    ensure(
      isDeepStrictEqual(observed, {
        ...binding,
        priorReader: 'passed',
        runtimeSchema: false,
        priorRevision: 1,
      }),
    );
    return;
  }
  ensure(alias === 'a' || alias === 'b');
  const { sessions, claims } = observed as { sessions: number[]; claims: unknown[] };
  ensure(
    Array.isArray(sessions) &&
      sessions.length === 2 &&
      sessions.every((pid) => Number.isSafeInteger(pid) && pid > 0) &&
      sessions[0] !== sessions[1],
  );
  // Neither lock order nor completion order determines which backend must win.
  const matches = (winner: number, other: number) => {
    const won = { session: winner, expected: 1, generation: 2, result: 'resumed' };
    const stale = { session: other, expected: 1, generation: null, result: 'stale' };
    return isDeepStrictEqual(claims, [won, stale]) || isDeepStrictEqual(claims, [stale, won]);
  };
  ensure(matches(sessions[0], sessions[1]) || matches(sessions[1], sessions[0]));
  ensure(
    isDeepStrictEqual(observed, {
      ...binding,
      sessions,
      claims,
      active: 1,
      conflictingIntent: 'conflict',
      duplicate: 'replay',
      otherOwner: 'unavailable',
      otherWorkspace: 'unavailable',
      expired: 'unavailable',
      fixtureWrite: 'denied',
      directTableWrite: 'denied',
    }),
  );
}
