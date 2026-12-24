import { type Exit, report } from './command.ts';

/** A verified failure dominates an unavailable prerequisite. Only the
 * independently installed operator may use this result as review evidence. */
export function ciDecision(execution: Exit, review: Exit): Exit {
  if (execution === 1 || review === 1) return 1;
  return execution === 0 && review === 0 ? 0 : 2;
}

// Keep the existing command discoverable without loading private evidence,
// running candidate code twice, or issuing a verdict from an untrusted tree.
if (import.meta.main) {
  report(
    'BASE04',
    'ci:gate',
    2,
    'use the protected operator to verify CI and independent decisions',
  );
}
