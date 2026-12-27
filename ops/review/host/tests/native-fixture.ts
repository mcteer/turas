import { type DeepsecScanResult, type DeepsecVerdict, issueDeepsec } from '../../deepsec.ts';
import { buildRequest, type RequestOverrides } from './host-fixture.ts';

/** The native grant carries no guest image, execution policy or writer. */
export function nativeRequest(overrides: RequestOverrides = {}) {
  const request = buildRequest(overrides);
  return {
    ...request,
    plan: { projectId: request.plan.projectId, reference: '8'.repeat(64) },
  };
}

/** Synthetic retained output, using the production result serializer (no external service). */
export function retainedResult(v: DeepsecVerdict) {
  const { version, candidate, attempt, projection, policy, issued } = v;
  const input = {
    version,
    candidate,
    attempt,
    projection,
    policy,
    issued,
    id: 'e'.repeat(64),
    files: ['src/example.ts'],
    config: {
      version: '2.3.16',
      agent: 'pi' as const,
      maxCostUsd: 5,
      maxDurationMs: 600000,
      ttlMs: v.expires - issued,
    },
  };
  const scan: DeepsecScanResult = {
    code: v.status === 'fail' ? 1 : 0,
    projectId: 'turas-fixture',
    scanned: input.files,
    ignored: [],
    comment: 'fixture result',
    evidence: [['project.json', 'f'.repeat(64)]],
  };
  const outcome = issueDeepsec(input, scan);
  if (!outcome.ok) throw Error('fixture output unavailable');
  return { input, scan, outcome };
}
