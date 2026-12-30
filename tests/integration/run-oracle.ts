// Fixed independently of the runtime from customer-v1 and the accepted VIEW06 exercise.
// These are public regression cases. Never import the protected evaluation holdouts.
export const runOracle = {
  procurement: {
    operator: 'Rin',
    elapsedDays: [2, 1],
    reviewerMinutes: [20, 20],
    before: ['S2.monitor', 'S2.recovery'],
    after: ['S2.monitor'],
    promoted: false,
    recoveryProofCount: 3,
  },
  engineering: { proofNeeded: 'Rollback', status: 'recovery-closed' },
  review: {
    revisions: 1,
    decisions: 1,
    receipts: 1,
    audits: 1,
    events: 1,
    deliveries: { 'posture-refresh': 1, 'draft-refresh': 1 },
  },
  access: {
    internal: ['admin', 'user'],
    deliveryOnly: ['assigned'],
    noReview: ['assigned', 'unassigned'],
    unavailable: ['unassigned', 'revoked', 'expired', 'wrong-workspace', 'mixed-comparison'],
  },
  triggers: [
    ['Brief me on Alder Procurement and its owner.', ['customer-posture']],
    ['Assess the maturity of Alder Procurement.', ['customer-maturity-journey']],
    [
      'What changed for Alder Procurement and what maturity proof is missing?',
      ['customer-posture', 'customer-maturity-journey'],
    ],
    ['What is a rollback?', []],
    ['Explain HTTP caching.', []],
  ],
} as const;
