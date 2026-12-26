import assert from 'node:assert/strict';
import type { CiApproval, CiPorts } from '../ci.ts';
import { candidateId, type openRecords } from '../records.ts';
import { attemptId } from '../release.ts';
import { verifyBrowserReceipt } from './browser-status.ts';

type Sources = {
  records: ReturnType<typeof openRecords>;
  /** Independent authenticated, revocation-aware execution controls. Never
   * derive custody or isolation claims from the task's own summary. */
  audit(signal: AbortSignal): Promise<unknown>;
};

type Pull = { number: number; branch: string; head: string; base: string };

/** Bind authenticated provider reads to the one approved PR. inspectCi verifies
 * the invocation, controls, task graph, logs and independent audit twice. */
export function terminalCiPorts(
  approved: CiApproval,
  { records, audit }: Sources,
  provider: Omit<CiPorts, 'boundary'> & {
    pulls(signal: AbortSignal): Promise<readonly Pull[]>;
  },
): CiPorts {
  const pin = structuredClone(approved);
  const { repository, head, base, pr } = pin.candidate;
  assert.equal(repository, 'mcteer/turas');
  assert.match(pin.ref, /^refs\/heads\/.+/);
  const branch = pin.ref.slice('refs/heads/'.length);
  const refs = [candidateId(pin.candidate), attemptId(pin), pin.controls, pin.qualification];
  function available(signal: AbortSignal) {
    signal.throwIfAborted();
    assert.ok(refs.every((ref) => records.available(ref)));
  }
  return {
    preview: structuredClone(provider.preview),
    now: () => provider.now(),
    verifyBrowser: (challenge, digest) =>
      verifyBrowserReceipt(records, attemptId(pin), challenge, digest),
    get: (path, signal) => provider.get(path, signal),
    async boundary(signal) {
      available(signal);
      const unchanged = records.fence();
      const proof = structuredClone(await audit(signal));
      available(signal);
      assert.ok(unchanged());
      return proof;
    },
    async current(signal) {
      available(signal);
      const unchanged = records.fence();
      const pulls = await provider.pulls(signal);
      signal.throwIfAborted();
      assert.ok(Array.isArray(pulls));
      const seen = new Set<number>();
      for (const pull of pulls) {
        assert.ok(Number.isSafeInteger(pull.number) && pull.number > 0 && !seen.has(pull.number));
        seen.add(pull.number);
        assert.ok(typeof pull.branch === 'string' && pull.branch);
        assert.match(pull.head, /^[0-9a-f]{40}$/);
        assert.match(pull.base, /^[0-9a-f]{40}$/);
        if (pull.number === pr) {
          assert.ok(pull.branch === branch && pull.head === head && pull.base === base);
        } else assert.ok(pull.branch !== branch && pull.head !== head);
      }
      assert.ok(seen.has(pr));
      const live = await provider.current(signal);
      available(signal);
      assert.ok(unchanged());
      if (
        !live ||
        live.candidate.repository !== repository ||
        live.candidate.base !== base ||
        live.candidate.head !== head ||
        live.candidate.pr !== pr ||
        !records.available(candidateId(live.candidate))
      )
        return null;
      return live;
    },
  };
}
