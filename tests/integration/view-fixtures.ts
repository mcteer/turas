// Fixed expectations from customer-v1. Keep these independent of the posture evaluator.
export const scenario = {
  fixture: 'customer-v1',
  request: 1,
  decision: 1,
  event: 'CustomerEventV1',
  rubric: {
    version: 1,
    rules: '4b38797395878d397e066e1bd67a940ee766cd1494562fcc3aff760ba7578e66',
    source: 'e586a8def1d6e52b5b9dd8dbcfe8928086977c09ecd81c05c1bad0cf7852e37e',
  },
  actors: ['admin', 'user', 'contributor', 'reviewer', 'assigned', 'unassigned'],
  denied: ['unassigned', 'revoked', 'expired', 'wrong-workspace', 'mixed-comparison'],
  engineering: { rollback: 'verified' },
  procurement: {
    elapsedDays: [2, 1],
    reviewerMinutes: [20, 20],
    before: ['S2.monitor', 'S2.recovery'],
    after: ['S2.monitor'],
    changed: ['S2.recovery'],
    decisionEffects: 1,
  },
} as const;
