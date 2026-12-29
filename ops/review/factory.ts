import { isDeepStrictEqual } from 'node:util';
import { type Candidate, candidateId, judgeRoutes } from './records.ts';
import { attemptId, nativeMergeStatus, strictReleaseChecks } from './release.ts';

type Entry = { path: string; mode: string; bytes: string };
export type CopyGrant = {
  key: 'pending' | 'unavailable' | 'denied' | 'failed' | 'passed' | 'unassigned';
  text: string;
};
const copyPath = 'scripts/baseline/deployment-copy.ts';

/** Inputs are complete, sorted, losslessly decoded snapshots from the protected reader.
 * Construct the permitted successor from trusted bytes. Never evaluate the proposed file. */
export function admitCopy(base: Entry[], head: Entry[], grant: CopyGrant) {
  if (
    base.length !== head.length ||
    !['pending', 'unavailable', 'denied', 'failed', 'passed', 'unassigned'].includes(grant.key) ||
    !/^[A-Za-z0-9 .,!?-]{1,120}$/.test(grant.text)
  )
    return false;
  let edited = false;
  for (const [i, file] of base.entries()) {
    const next = head[i];
    if (
      !next ||
      next.path !== file.path ||
      next.mode !== file.mode ||
      (i > 0 && base[i - 1].path >= file.path)
    )
      return false;
    if (file.path !== copyPath) {
      if (file.bytes !== next.bytes) return false;
      continue;
    }
    if (file.mode !== '100644' || file.bytes === next.bytes) return false;
    const prefix = `  ${grant.key}: '`;
    const lines = file.bytes.split('\n');
    const fields = lines.filter((line) => line.startsWith(prefix));
    if (fields.length !== 1 || !/^ {2}[a-z]+: '[A-Za-z0-9 .,!?-]{1,120}',$/.test(fields[0]))
      return false;
    lines[lines.indexOf(fields[0])] = `${prefix + grant.text}',`;
    if (next.bytes !== lines.join('\n')) return false;
    edited = true;
  }
  return edited;
}

type Pin = { subject: string; attempt: string };
export type PilotFacts = {
  candidate: Candidate;
  run: Parameters<typeof attemptId>[0];
  base: string;
  head: string;
  policy: string;
  protection: unknown;
  prOnly: boolean;
  bypass: boolean;
  autoMerge: boolean;
  nativeStatus: Parameters<typeof nativeMergeStatus>[0]['nativeStatus'];
  preview: { head: string; target: string; webKit: string; projection: string } | null;
  checks: string;
  deepsec: string;
  prompt: string;
  isolated: boolean;
  authorized: boolean;
  grantExpires: number;
  writer: string;
  judge: (Pin & { model: string; security: string; efficacy: string }) | null;
  retention: string;
  live: boolean;
  control: boolean;
  peerReview: boolean;
};

/** Protected receiver only. Eligibility is scoped to a routine report. No merge capability. */
export function pilotReady(pin: Pin, f: PilotFacts, now: number): boolean {
  try {
    const { candidate: c, judge: j } = f;
    return (
      Number.isSafeInteger(now) &&
      now >= 0 &&
      Number.isSafeInteger(f.grantExpires) &&
      now < f.grantExpires &&
      f.authorized === true &&
      typeof f.live === 'boolean' &&
      f.control === false &&
      c.repository === 'mcteer/turas' &&
      c.base === f.base &&
      c.head === f.head &&
      c.policy === f.policy &&
      candidateId(c) === pin.subject &&
      attemptId(f.run) === pin.attempt &&
      strictReleaseChecks(f.protection) &&
      f.prOnly === true &&
      f.bypass === false &&
      f.autoMerge === false &&
      nativeMergeStatus({ attempt: pin.attempt, nativeStatus: f.nativeStatus }, c, f.run) &&
      isDeepStrictEqual(f.preview, {
        head: c.head,
        target: 'preview',
        webKit: 'passed',
        projection: c.projection,
      }) &&
      f.checks === 'passed' &&
      f.deepsec === 'passed' &&
      f.prompt === 'unchanged' &&
      f.isolated === true &&
      f.retention === 'zero' &&
      !!j &&
      j.attempt === pin.attempt &&
      j.subject === pin.subject &&
      [j.model, f.writer].every((m) => typeof m === 'string' && /^[a-z0-9./_-]{1,128}$/.test(m)) &&
      judgeRoutes.some((route) => route.model === j.model) &&
      j.model !== f.writer &&
      j.security === 'passed' &&
      j.efficacy === 'passed'
    );
  } catch {
    return false;
  }
}

export type Cycle = {
  request: string;
  outcome: string;
  workload: string;
  operator: string;
  grant: string;
  policy: string;
  deadline: number;
  calls: number;
  cost: number;
};
/** Invoke inside the request owner's transaction after a current authority lookup.
 * A resume returns existing state. It never replenishes the meter. */
export function admitCycle(c: Cycle, existing: Cycle | null, current: boolean, now: number) {
  if (
    current !== true ||
    c.workload !== 'deployment-report' ||
    !/^[a-f0-9]{64}$/.test(c.policy) ||
    ![c.request, c.outcome, c.operator, c.grant].every(
      (x) => typeof x === 'string' && /^[a-z0-9_-]{1,80}$/.test(x),
    ) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    ![c.deadline, c.calls, c.cost].every((x) => Number.isSafeInteger(x) && x > 0) ||
    now >= c.deadline
  )
    return 'hold';
  return existing === null ? 'start' : isDeepStrictEqual(existing, c) ? 'resume' : 'hold';
}

/** Separate control track. This review alone never gives release authority. */
export function controlReview(
  head: string,
  r: Pick<PilotFacts, 'live' | 'peerReview'> & {
    revision: string;
    independent: boolean;
    denied: boolean;
    rollback: boolean;
  },
) {
  return (
    /^[a-f0-9]{40}$/.test(head) &&
    r.revision === head &&
    r.independent === true &&
    r.denied === true &&
    r.rollback === true &&
    (r.live === false || (r.live === true && r.peerReview === true))
  );
}
