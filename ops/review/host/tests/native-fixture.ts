import { buildRequest, type RequestOverrides } from './host-fixture.ts';

/** The native grant carries no guest image, execution policy or writer. */
export function nativeRequest(overrides: RequestOverrides = {}) {
  const request = buildRequest(overrides);
  return {
    ...request,
    plan: { projectId: request.plan.projectId, reference: '8'.repeat(64) },
  };
}
