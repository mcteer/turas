import { id } from './research-oracle.ts';
// All alternatives use the same release, failure injection and recovery
// observation. Unknown timings must not rank as zero.
export const workflow = {
  id: id(100),
  task: 'Hold a deployment on failed verification',
  adverse: 'An approval arrives after the deployment was superseded',
  recovery: 'Confirm the prior revision still serves and discard the stale approval',
  acceptance: 'Block all ten stale approvals and restore within five minutes',
  improvement: 'Reduce median manual checks per release from two to one without a missed denial',
  candidates: ['existing', 'native', 'integration', 'competitor'],
} as const;
export const entitlement = {
  team: id(102),
  plan: 'team',
  region: 'eu',
  version: '1.2.0',
  enabled: true,
  dependencies: true,
} as const;
export const history = ['private-alpha', 'public-beta', 'ga'].map((state, index) => ({
  capability: id(103),
  revision: id(110 + index),
  state,
  effective: `2026-0${index + 1}-01T00:00:00Z`,
  plans: ['team'],
  regions: ['eu'],
  versions: ['1.2.0'],
}));

export const trials = workflow.candidates.map((option, i) => ({
  workflow: workflow.id,
  option,
  revision: id(130 + i),
  attempts: 10,
  denied: 10,
  checks: [2, 1, 1, 0][i],
  recoverySeconds: [240, 220, 220, 120][i],
  tier: i === 3 ? 'beta' : 'ga',
  entitled: true,
  dependencies: true,
}));

// Separate synthetic observations for the Procurement approval exercise.
// These are failure checks, never evidence of customer savings or adoption.
export const approvalWorkflow = {
  id: id(140),
  task: 'Reconcile a purchase request after an interrupted approval',
  adverse: 'A late duplicate arrives after the original approval was recorded',
  recovery: 'Reconcile the original receipt without approving the request twice',
  acceptance:
    'Reject ten duplicates, require at most one manual check and reconcile in five minutes',
  threshold: { attempts: 10, checks: 1, recoverySeconds: 300 },
};
export const approvalTrials = [
  { option: 'existing', checks: 2, recoverySeconds: 260, tier: 'ga' },
  { option: 'native', checks: 1, recoverySeconds: 195, tier: 'ga' },
  { option: 'integration', checks: 2, recoverySeconds: 310, tier: 'ga' },
  { option: 'competitor', checks: 1, recoverySeconds: 170, tier: 'beta' },
].map((observation, index) => ({
  ...observation,
  workflow: approvalWorkflow.id,
  revision: id(141 + index),
  attempts: 10,
  denied: 10,
  entitled: true,
  dependencies: true,
}));
