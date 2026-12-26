import assert from 'node:assert/strict';
import { strictReleaseChecks } from '../release.ts';

const native = 'Vercel CI';
const obsolete = ['turas / release', 'vercel ci (native //#ci:checks)'];
const vercelApp = 8329;
export const REQUIRED_CHECKS = [
  { name: native, role: 'native execution observation', appId: vercelApp },
];

/** Decode `gh api --include` only when the response is a complete single page. */
export function singlePage(response: string): unknown {
  const boundary = /\r?\n\r?\n/.exec(response);
  assert.ok(boundary, 'missing GitHub response headers');
  const headers = response.slice(0, boundary.index);
  assert.match(headers, /^HTTP\/\d+(?:\.\d+)? 200(?:\s|$)/);
  assert.doesNotMatch(headers, /^link\s*:/im, 'paginated GitHub response');
  return JSON.parse(response.slice(boundary.index + boundary[0].length));
}

type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}
function page(rows: unknown, key: 'name' | 'context'): Row[] {
  // Both endpoints request 100. Status history has no total: a full page
  // cannot establish completeness, even if there might be exactly 100 rows.
  assert.ok(Array.isArray(rows) && rows.length < 100, 'missing or paginated check evidence');
  for (const row of rows) assert.ok(typeof object(row)[key] === 'string' && row[key].length);
  return rows;
}

// Match the provider's raw canonical route, never follow or normalize a URL.
// Different refs at the same SHA can report different Vercel invocations.
function statusInvocation(target: unknown) {
  if (typeof target !== 'string') return null;
  const route =
    /^https:\/\/vercel\.com\/[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?\/~\/ci\/([A-Za-z0-9]{24})$/;
  // GitHub links use the short dashboard ID. Vercel's tree and every task
  // definition carry the fully qualified invocation ID instead.
  const id = route.exec(target)?.[1];
  return id ? `invo1_${id}` : null;
}

/** GETs must be scoped to one immutable commit. A check run cannot stand
 * in for Vercel's status, and the status cannot establish its own App pin. */
export function cutoverChecks(
  head: string,
  checks: unknown,
  history: unknown,
  protection: unknown,
) {
  assert.match(head, /^[a-f0-9]{40}$/);
  const runs = page(object(checks).check_runs, 'name');
  assert.equal(object(checks).total_count, runs.length, 'incomplete check runs');
  const statuses = page(history, 'context');
  const policy = object(object(protection).required_status_checks);
  const enforced = strictReleaseChecks(policy);

  // A retired name on either channel or a lookalike of the native status
  // would give an ambiguous view of which gate succeeded.
  const labels = [
    ...runs.map((r) => r.name as string),
    ...statuses.map((s) => s.context as string),
  ];
  const collision = labels.some((name) => {
    const key = name.trim().toLowerCase();
    return obsolete.includes(key) || (key === native.toLowerCase() && name !== native);
  });
  // GitHub lists statuses newest first. Never search for an earlier green
  // result; reject mixed issuers, reversed order and ambiguous ties.
  const vercel = statuses.filter((row) => row.context === native);
  const times = vercel.map((row) =>
    typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN,
  );
  const invocationId = statusInvocation(vercel[0]?.target_url);
  const nativePassed =
    invocationId !== null &&
    !collision &&
    !runs.some((row) => row.name === native) &&
    vercel[0]?.state === 'success' &&
    vercel.every((row, index) => {
      const creator = object(row.creator);
      return (
        creator.id === 35613825 &&
        creator.login === 'vercel[bot]' &&
        (row.sha === undefined || row.sha === head) &&
        Number.isFinite(times[index]) &&
        (index === 0 || times[index] < times[index - 1])
      );
    });
  const observed = [...new Set(labels)];
  const passed = nativePassed ? [native] : [];
  const nativeStatus =
    enforced && nativePassed
      ? ({ context: native, appId: vercelApp, head, invocationId, state: 'success' } as const)
      : null;
  return {
    head,
    nativeStatus,
    enforced,
    observed,
    passed,
    confirmed: enforced ? passed : [],
    otherContexts: observed.filter((name) => !REQUIRED_CHECKS.some((check) => check.name === name)),
    checkRuns: runs.map((r) => ({
      name: r.name,
      status: r.status,
      conclusion: r.conclusion,
      appId: object(r.app).id,
    })),
    commitStatuses: statuses.map((s) => ({
      context: s.context,
      state: s.state,
      createdAt: s.created_at,
      creatorId: object(s.creator).id,
      creatorLogin: object(s.creator).login,
    })),
  };
}
