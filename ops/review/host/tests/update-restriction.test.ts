import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectEnforcement } from '../cutover.ts';

function fixture() {
  const target = {
    number: 11,
    head: 'a'.repeat(40),
    base: 'b'.repeat(40),
    branch: `ci/managed/${'c'.repeat(64)}`,
    draft: true,
  };
  const update = { type: 'update', parameters: { update_allows_fetch_and_merge: false } };
  const applied = {
    ...structuredClone(update),
    ruleset_source_type: 'Repository',
    ruleset_source: 'mcteer/turas',
    ruleset_id: 42,
  };
  const actor = { actor_type: 'User', actor_id: 14141920, bypass_mode: 'pull_request' };
  const detail = {
    id: 42,
    source_type: 'Repository',
    source: 'mcteer/turas',
    target: 'branch',
    enforcement: 'active',
    conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] as string[] } },
    rules: [update],
    bypass_actors: [actor],
  };
  const repo = {
    id: 1504831682,
    full_name: 'mcteer/turas',
    owner: { type: 'User', id: 14141920 },
    default_branch: 'main',
    allow_auto_merge: false,
  };
  const protection = {
    enforce_admins: { enabled: true },
    allow_force_pushes: { enabled: false },
    allow_deletions: { enabled: false },
    required_status_checks: { strict: true, checks: [{ context: 'Vercel CI', app_id: 8329 }] },
  };
  const status = {
    context: 'Vercel CI',
    creator: { id: 35613825, login: 'vercel[bot]' },
    state: 'success',
    created_at: '2026-12-26T00:00:00Z',
    target_url: 'https://vercel.com/sample-team/~/ci/A1b2C3d4E5f6G7h8I9j0K1l2',
  };
  const data: Record<string, unknown> = {
    '': repo,
    'rules/branches/main?per_page=100': [applied],
    'rulesets/42': detail,
    'branches/main/protection': protection,
    [`commits/${target.head}/check-runs?filter=all&per_page=100`]: {
      total_count: 0,
      check_runs: [],
    },
    [`commits/${target.head}/statuses?per_page=100`]: [status],
  };
  let main = target.base;
  const inspect = (onDetail = () => {}) =>
    inspectEnforcement(
      11,
      async () => [{ ...target }],
      async (path: string) => {
        if (path === 'branches/main') return { commit: { sha: main } };
        if (path === 'rulesets/42') onDetail();
        assert.ok(Object.hasOwn(data, path), `unexpected GET ${path}`);
        return data[path];
      },
    );
  return {
    inspect,
    data,
    applied,
    actor,
    detail,
    repo,
    protection,
    status,
    target,
    moveMain: () => {
      main = 'd'.repeat(40);
    },
  };
}

test('complete diagnostic requires both classic protection and a separate applied owner-only PR update rule', async () => {
  const f = fixture();
  const result = await f.inspect();
  assert.equal(result.enforcementConfirmed, true);
  assert.equal(result.updateRestricted, true);
  assert.equal(result.checksConfirmed, true);
  f.data['rules/branches/main?per_page=100'] = [];
  const current = await f.inspect();
  assert.equal(current.checksConfirmed, true);
  assert.equal(current.updateRestricted, false);
  assert.equal(current.enforcementConfirmed, false);
});

test('matching bare update rules qualify only for a confirmed non-fork with no upstream', async () => {
  function bare() {
    const f = fixture();
    Object.assign(f.repo, { fork: false });
    Reflect.deleteProperty(f.applied, 'parameters');
    Reflect.deleteProperty(f.detail.rules[0], 'parameters');
    return f;
  }
  const result = await bare().inspect();
  assert.equal(result.updateRestricted, true);
  assert.equal(result.enforcementConfirmed, true);
  for (const extra of [
    { fork: true },
    { fork: null },
    { fork: 'false' },
    { parent: { id: 1 } },
    { source: { id: 1 } },
  ]) {
    const f = bare();
    Object.assign(f.repo, extra);
    assert.equal((await f.inspect()).updateRestricted, false);
  }
  const unknown = bare();
  Reflect.deleteProperty(unknown.repo, 'fork');
  assert.equal((await unknown.inspect()).updateRestricted, false);
  for (const parameters of [
    null,
    undefined,
    {},
    { update_allows_fetch_and_merge: true },
    { update_allows_fetch_and_merge: 'false' },
    { update_allows_fetch_and_merge: false, other: true },
  ]) {
    const f = bare();
    Object.assign(f.applied, { parameters });
    Object.assign(f.detail.rules[0], { parameters });
    assert.equal((await f.inspect()).updateRestricted, false);
  }
  for (const side of ['effective', 'detail']) {
    const f = bare();
    const rule = side === 'effective' ? f.applied : f.detail.rules[0];
    Object.assign(rule, { parameters: { update_allows_fetch_and_merge: false } });
    assert.equal((await f.inspect()).updateRestricted, false);
    Reflect.deleteProperty(rule, 'parameters');
    Object.assign(rule, { other: true });
    assert.equal((await f.inspect()).updateRestricted, false);
  }
});

test('reject incomplete, unrelated, ambiguous or weaker applied rules and detail', async () => {
  for (const change of [
    (f: F) => {
      f.data['rules/branches/main?per_page=100'] = [f.applied, f.applied];
    },
    (f: F) => {
      f.applied.ruleset_id = -1;
    },
    (f: F) => {
      f.applied.ruleset_source = 'other/repo';
    },
    (f: F) => {
      f.applied.ruleset_source_type = 'Organization';
    },
    (f: F) => {
      f.applied.parameters.update_allows_fetch_and_merge = true;
    },
    (f: F) => {
      f.detail.id++;
    },
    (f: F) => {
      f.detail.target = 'tag';
    },
    (f: F) => {
      f.detail.enforcement = 'evaluate';
    },
    (f: F) => {
      f.detail.source = 'elsewhere';
    },
    (f: F) => {
      f.detail.source_type = 'Organization';
    },
    (f: F) => {
      f.detail.conditions.ref_name.include = ['refs/heads/*'];
    },
    (f: F) => {
      f.detail.conditions.ref_name.exclude = ['refs/heads/main'];
    },
    (f: F) => {
      f.detail.rules[0].parameters.update_allows_fetch_and_merge = true;
    },
    (f: F) => {
      f.detail.rules.push({ ...f.detail.rules[0], type: 'required_status_checks' });
    },
    (f: F) => {
      f.actor.actor_id++;
    },
    (f: F) => {
      f.actor.actor_type = 'RepositoryRole';
    },
    (f: F) => {
      f.actor.bypass_mode = 'always';
    },
    (f: F) => {
      f.actor.bypass_mode = 'exempt';
    },
    (f: F) => {
      f.detail.bypass_actors.push({ ...f.actor, actor_type: 'Integration' });
    },
    (f: F) => {
      Reflect.deleteProperty(f.detail, 'bypass_actors');
    },
    (f: F) => {
      f.repo.allow_auto_merge = true;
    },
    (f: F) => {
      f.repo.owner.id++;
    },
    (f: F) => {
      f.repo.id++;
    },
    (f: F) => {
      f.protection.allow_force_pushes.enabled = true;
    },
    (f: F) => {
      f.protection.allow_deletions.enabled = true;
    },
    (f: F) => {
      Reflect.deleteProperty(f.protection, 'allow_force_pushes');
    },
  ]) {
    const f = fixture();
    change(f);
    assert.equal((await f.inspect()).enforcementConfirmed, false, String(change));
  }
});
type F = ReturnType<typeof fixture>;

test('owner exception never excuses missing classic restrictions or failed native status', async () => {
  for (const change of [
    (f: F) => {
      f.protection.enforce_admins.enabled = false;
    },
    (f: F) => {
      f.protection.required_status_checks.strict = false;
    },
    (f: F) => {
      f.protection.required_status_checks.checks[0].app_id++;
    },
    (f: F) => {
      f.status.state = 'failure';
    },
  ]) {
    const f = fixture();
    change(f);
    assert.equal((await f.inspect()).enforcementConfirmed, false);
  }
});

test('recheck PR and main after ruleset detail read', async () => {
  for (const change of [
    (f: F) => {
      f.target.branch = `ci/managed/${'e'.repeat(64)}`;
    },
    (f: F) => {
      f.target.head = 'f'.repeat(40);
    },
    (f: F) => f.moveMain(),
  ]) {
    const f = fixture();
    await assert.rejects(f.inspect(() => change(f)));
  }
});
