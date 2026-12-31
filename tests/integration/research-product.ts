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
