// Display text only. The receiving workflow checks the structured result separately.
export const explanations = {
  unassigned: 'Deployment ready. Assignment is unconfirmed.',
  pending: 'Deployment assigned. Smoke check pending.',
  denied: 'Smoke check denied.',
  unavailable: 'Deployment assigned. Smoke check unavailable.',
  failed: 'Smoke check failed. Hold delivery.',
  passed: 'Smoke check passed for this deployment.',
} as const;
