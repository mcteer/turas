// Public acceptance examples frozen before the knowledge implementation.
// Private ranking holdouts must never enter the candidate package.
export const knowledgeOracle = {
  grants: [
    // persona, contribute to Alder, read Alder delivery, read internal, manage
    ['admin', true, true, true, true],
    ['other-admin', true, true, true, true],
    ['user', true, true, true, false],
    ['assigned', true, true, false, false],
    ['unassigned', false, false, false, false],
    ['revoked', false, false, false, false],
    ['expired', false, false, false, false],
    ['other-workspace', false, false, false, false],
  ],
  submission: {
    subject: 'Alder Procurement',
    text: 'Use a second approver only after the outage drill.',
    observed: '2026-12-20T08:30:00.000Z',
    repeated: { receipts: 1, audits: 1, events: 1, visiblePassages: 0 },
    returned: { reason: 'Supply the drill date.', active: false },
  },
  citation: {
    original: '🧭 Cafe\u0301\n\nCafe\u0301',
    normalized: 'Café',
    ranges: [
      [2, 7],
      [9, 14],
    ],
    warning: 'Do not bypass the second approval.',
  },
  risk: {
    key: 'SYN-OUTAGE-7',
    turns: ['initial', 'follow-up'],
    issues: 1,
    observations: 2,
    discoveryReceipts: 2,
    versions: { '1.2.0': 'affected', '1.2.1': 'fixed' },
    duringOutage: { keyed: true, lexical: true, semantic: false },
  },
  question: {
    text: 'How does Procurement handle a missing approver?',
    required: ['alder-delivery', 'shared-procedure'],
    forbidden: ['birch-decoy', 'other-workspace-decoy', 'private-lineage'],
    generalFollowUp: { privateCitations: 0 },
  },
  decisionRace: { committed: 1, stale: 1, validHeads: 1 },
  withdrawn: {
    reused: 0,
    lateWrites: 0,
    staleExports: 0,
    resurrectedAfterRollback: 0,
    engagements: 1,
    feedback: 1,
  },
  procurement: {
    operator: 'Rin',
    elapsedDays: [2, 1],
    reviewerMinutes: [20, 20],
    before: ['S2.monitor', 'S2.recovery'],
    after: ['S2.monitor'],
    promoted: false,
    recoveryProofCount: 3,
  },
} as const;
