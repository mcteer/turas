import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { cutoverChecks, singlePage } from './cutover-checks.ts';
import { readManagedPulls } from './routing.ts';

type Pulls = () => ReturnType<typeof readManagedPulls>;
type Get = (path: string) => Promise<unknown>;
const repository = 'mcteer/turas';
const owner = 14141920;

/** Read all evidence between two identical authenticated PR and main snapshots. */
async function stableTarget<T>(
  pr: number,
  pulls: Pulls,
  get: Get,
  inspect: (target: Awaited<ReturnType<Pulls>>[number]) => Promise<T>,
) {
  assert.ok(Number.isSafeInteger(pr) && pr > 0);
  async function target() {
    const rows = await pulls();
    const row = rows.find((x) => x.number === pr);
    assert.ok(row && /^ci\/managed\/[a-f0-9]{64}$/.test(row.branch));
    assert.equal(rows.filter((x) => x.head === row.head || x.branch === row.branch).length, 1);
    const main = (await get('branches/main')) as { commit: { sha: string } };
    assert.equal(main.commit.sha, row.base);
    return { ...row };
  }
  const start = await target();
  const result = await inspect(start);
  assert.deepEqual(await target(), start);
  return result;
}

async function classic(start: Awaited<ReturnType<Pulls>>[number], get: Get) {
  const commit = `commits/${start.head}`;
  const [runs, statuses, protection] = await Promise.all([
    get(`${commit}/check-runs?filter=all&per_page=100`),
    get(`${commit}/statuses?per_page=100`),
    get('branches/main/protection'),
  ]);
  const checks = cutoverChecks(start.head, runs, statuses, protection);
  const admins =
    (protection as { enforce_admins?: { enabled?: boolean } })?.enforce_admins?.enabled === true;
  return {
    protection,
    result: {
      pr: start.number,
      head: start.head,
      base: start.base,
      draft: start.draft,
      admins,
      nativeStatus: admins ? checks.nativeStatus : null,
      enforced: checks.enforced,
      passed: checks.passed,
      checksConfirmed: admins && checks.nativeStatus !== null,
    },
  };
}

/** Classic status diagnostic only; it cannot confirm exclusive update rights. */
export async function inspectCutover(pr: number, pulls: Pulls, get: Get) {
  return stableTarget(pr, pulls, get, async (target) => (await classic(target, get)).result);
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** The owner exception belongs only to this update rule, never to CI. GitHub
 * omits bypass_actors without ruleset write access; absence is not proof. */
async function updateRestriction(get: Get, protection: unknown) {
  const [metadata, rules] = await Promise.all([get(''), get('rules/branches/main?per_page=100')]);
  const repo = object(metadata);
  const policy = object(protection);
  if (
    repo.id !== 1504831682 ||
    repo.full_name !== repository ||
    object(repo.owner).id !== owner ||
    object(repo.owner).type !== 'User' ||
    repo.default_branch !== 'main' ||
    repo.allow_auto_merge !== false ||
    object(policy.allow_force_pushes).enabled !== false ||
    object(policy.allow_deletions).enabled !== false ||
    !Array.isArray(rules) ||
    rules.length !== 1
  )
    return false;
  const { ruleset_id: id, ruleset_source_type, ruleset_source, ...update } = object(rules[0]);
  // GitHub can omit the whole parameters object. No default is documented:
  // upstream sync is inapplicable only on a confirmed non-fork. Both GETs
  // must return the same exact rule; never normalize partial parameters.
  const bareNonFork =
    repo.fork === false &&
    !Object.hasOwn(repo, 'parent') &&
    !Object.hasOwn(repo, 'source') &&
    isDeepStrictEqual(update, { type: 'update' });
  const explicit = { type: 'update', parameters: { update_allows_fetch_and_merge: false } };
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    ruleset_source_type !== 'Repository' ||
    ruleset_source !== repository ||
    (!bareNonFork && !isDeepStrictEqual(update, explicit))
  )
    return false;
  const detail = object(await get(`rulesets/${id}`));
  return (
    detail.id === id &&
    detail.source_type === 'Repository' &&
    detail.source === repository &&
    detail.target === 'branch' &&
    detail.enforcement === 'active' &&
    isDeepStrictEqual(detail.conditions, {
      ref_name: { include: ['refs/heads/main'], exclude: [] },
    }) &&
    isDeepStrictEqual(detail.rules, [update]) &&
    isDeepStrictEqual(detail.bypass_actors, [
      { actor_type: 'User', actor_id: owner, bypass_mode: 'pull_request' },
    ])
  );
}

/** Combined read-only diagnostic, not an action grant or proof of live denial. */
export async function inspectEnforcement(pr: number, pulls: Pulls, get: Get) {
  return stableTarget(pr, pulls, get, async (target) => {
    const { result, protection } = await classic(target, get);
    const updateRestricted = await updateRestriction(get, protection);
    return {
      ...result,
      updateRestricted,
      enforcementConfirmed: result.checksConfirmed && updateRestricted,
    };
  });
}

if (import.meta.main) {
  try {
    assert.ok(process.argv.length === 3 && /^[1-9]\d*$/.test(process.argv[2]));
    const signal = AbortSignal.timeout(30000);
    const result = await inspectEnforcement(
      Number(process.argv[2]),
      () => readManagedPulls(signal),
      async (path) => {
        const { stdout } = await promisify(execFile)(
          'gh',
          [
            'api',
            '--method',
            'GET',
            '--hostname',
            'github.com',
            '--include',
            `repos/${repository}${path ? `/${path}` : ''}`,
          ],
          { signal, timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
        );
        return singlePage(stdout);
      },
    );
    console.log(JSON.stringify(result));
    if (!result.enforcementConfirmed) process.exitCode = 2;
  } catch {
    console.error('Managed cutover readback unavailable');
    process.exitCode = 2;
  }
}
