import { instant, shape, validateEnvelope } from './data-policy.ts';
import { handle } from './research-contract.ts';

const states = [
  'private-alpha',
  'public-alpha',
  'private-beta',
  'public-beta',
  'ga',
  'retired',
  'roadmap',
] as const;
const field = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-z0-9][a-z0-9._-]{0,62}$/.test(v);
function terms(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every(field) && new Set(v).size === v.length;
}
function release(value: unknown) {
  if (
    !shape(value, [
      'capability',
      'revision',
      'state',
      'effective',
      'plans',
      'regions',
      'versions',
    ]) ||
    !handle(value.capability) ||
    !handle(value.revision) ||
    !instant(value.effective) ||
    !terms(value.plans) ||
    !terms(value.regions) ||
    !terms(value.versions)
  )
    return null;
  const state = states.find((s) => s === value.state);
  return state
    ? {
        state,
        effective: value.effective,
        revision: value.revision,
        capability: value.capability,
        plans: value.plans,
        regions: value.regions,
        versions: value.versions,
      }
    : null;
}
/** Use a scoped service projection. A forecast never changes release state.
 * Require fresh support for every applicable historical row before delivery. */
export function assembleCapabilityReport(
  capability: string,
  rows: readonly unknown[],
  account: unknown,
  asOf: string,
  permitted: (revision: string) => boolean,
) {
  if (
    !handle(capability) ||
    !instant(asOf) ||
    !Array.isArray(rows) ||
    !validateEnvelope(rows) ||
    !validateEnvelope(account) ||
    !shape(account, ['team', 'plan', 'region', 'version', 'enabled', 'dependencies']) ||
    !handle(account.team)
  )
    return null;
  const accepted: NonNullable<ReturnType<typeof release>>[] = [];
  let incomplete = false;
  for (const row of rows) {
    const item = release(row);
    if (!item || item.capability !== capability) {
      incomplete = true;
      continue;
    }
    if (Date.parse(item.effective) > Date.parse(asOf)) continue;
    if (!permitted(item.revision)) {
      incomplete = true;
      continue;
    }
    accepted.push(item);
  }
  accepted.sort(
    (a, b) =>
      Date.parse(b.effective) - Date.parse(a.effective) || a.revision.localeCompare(b.revision),
  );
  const changes = accepted.filter((item) => item.state !== 'roadmap');
  const latest = changes[0];
  const tied = changes.filter(
    (item) => Date.parse(item.effective) === Date.parse(latest.effective),
  );
  const state =
    incomplete || !latest || tied.some((item) => item.state !== latest.state)
      ? 'unknown'
      : latest.state;
  const { plan, region, version } = account;
  const eligible =
    state === 'ga' &&
    account.enabled === true &&
    account.dependencies === true &&
    field(plan) &&
    field(region) &&
    field(version) &&
    tied.every(
      (item) =>
        item.plans.includes(plan) &&
        item.regions.includes(region) &&
        item.versions.includes(version),
    );
  const evidence = accepted.map((item) => item.revision);
  if (!evidence.every(permitted)) return null;
  return {
    state,
    eligible,
    sections: [
      { title: 'Decision and customer impact', action: eligible ? 'eligible' : 'withhold' },
      { title: 'Available capabilities', capability, state, eligible },
      { title: 'Changes and retirements', items: changes },
      {
        title: 'Prerelease and roadmap',
        items: accepted.filter((row) => row.state !== 'ga' && row.state !== 'retired'),
      },
      {
        title: 'Gaps and next checks',
        verify: eligible
          ? []
          : state === 'unknown'
            ? ['release evidence']
            : ['release scope', 'tenant entitlement', 'dependencies'],
      },
      { title: 'Evidence and coverage', asOf, evidence, incomplete },
    ],
  };
}

/** Compare independently observed trials against a common workflow and
 * the receiving team's acceptance thresholds. Missing proof cannot rank. */
export function compareWorkflow(
  workflow: string,
  rows: readonly unknown[],
  permitted: (revision: string) => boolean,
  threshold: { attempts: number; checks: number; recoverySeconds: number },
) {
  const options = ['existing', 'native', 'integration', 'competitor'];
  if (
    !handle(workflow) ||
    !Array.isArray(rows) ||
    !validateEnvelope(rows) ||
    rows.length !== options.length ||
    !validateEnvelope(threshold) ||
    !shape(threshold, ['attempts', 'checks', 'recoverySeconds']) ||
    !Object.values(threshold).every((n) => Number.isSafeInteger(n) && n >= 0) ||
    threshold.attempts < 1
  )
    return null;
  const seen = new Set<string>();
  const evidence = new Set<string>();
  const matrix = [];
  for (const row of rows) {
    if (
      !shape(row, [
        'workflow',
        'option',
        'revision',
        'attempts',
        'denied',
        'checks',
        'recoverySeconds',
        'tier',
        'entitled',
        'dependencies',
      ]) ||
      row.workflow !== workflow ||
      typeof row.option !== 'string' ||
      !options.includes(row.option) ||
      seen.has(row.option) ||
      !handle(row.revision) ||
      evidence.has(row.revision)
    )
      return null;
    seen.add(row.option);
    const { checks, recoverySeconds, attempts, denied } = row;
    if (
      !permitted(row.revision) ||
      attempts !== threshold.attempts ||
      typeof checks !== 'number' ||
      typeof recoverySeconds !== 'number' ||
      typeof denied !== 'number' ||
      ![denied, checks, recoverySeconds].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      denied > attempts ||
      (row.tier !== 'ga' && row.tier !== 'beta') ||
      typeof row.entitled !== 'boolean' ||
      typeof row.dependencies !== 'boolean'
    ) {
      matrix.push({ option: row.option, result: 'unknown', checks: null });
      continue;
    }
    evidence.add(row.revision);
    const meets =
      denied === attempts &&
      checks <= threshold.checks &&
      recoverySeconds <= threshold.recoverySeconds &&
      row.entitled &&
      row.dependencies;
    matrix.push({
      option: row.option,
      result: !meets ? 'fails' : row.tier === 'ga' ? 'passes' : 'trial',
      checks,
      recoverySeconds,
      revision: row.revision,
    });
  }
  return [...evidence].every(permitted)
    ? matrix.sort((a, b) => options.indexOf(a.option) - options.indexOf(b.option))
    : null;
}
