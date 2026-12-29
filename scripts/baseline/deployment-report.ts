import { explanations } from './deployment-copy.ts';

type Binding = { deployment: string; revision: string };
type Smoke = Exclude<keyof typeof explanations, 'unassigned'>;
type Facts = Binding & {
  version: 1;
  observedAt: number;
  ready: true;
  assigned: boolean;
  smoke: Smoke;
};
const unavailable = { state: 'unavailable' } as const;

/** Render only the authenticated reader's exact observation. This output cannot authorize delivery. */
export function deploymentReport(binding: Binding, observation: unknown) {
  if (!observation || typeof observation !== 'object' || Array.isArray(observation))
    return unavailable;
  const keys = ['version', 'deployment', 'revision', 'observedAt', 'ready', 'assigned', 'smoke'];
  if (
    Object.keys(observation).length !== keys.length ||
    !keys.every((k) => Object.hasOwn(observation, k))
  )
    return unavailable;
  const { version, deployment, revision, observedAt, ready, assigned, smoke } =
    observation as Facts;
  if (
    version !== 1 ||
    typeof deployment !== 'string' ||
    !/^dpl_[a-zA-Z0-9_-]{1,128}$/.test(deployment) ||
    deployment !== binding.deployment ||
    typeof revision !== 'string' ||
    !/^[a-f0-9]{40}$/.test(revision) ||
    revision !== binding.revision ||
    !Number.isSafeInteger(observedAt) ||
    observedAt <= 0 ||
    ready !== true ||
    typeof assigned !== 'boolean' ||
    typeof smoke !== 'string' ||
    !['passed', 'failed', 'unavailable', 'denied', 'pending'].includes(smoke) ||
    (!assigned && (smoke === 'passed' || smoke === 'failed'))
  )
    return unavailable;
  const facts: Facts = { version, deployment, revision, observedAt, ready, assigned, smoke };
  const state = !assigned
    ? 'unassigned'
    : smoke === 'passed' || smoke === 'failed'
      ? smoke
      : 'unverified';
  return { state, facts, explanation: explanations[assigned ? smoke : 'unassigned'] } as const;
}
