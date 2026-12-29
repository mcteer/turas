import {
  type CustomerRequest,
  type CustomerStore,
  customerService,
} from '../../src/server/data-customer.ts';
import { validateRequest } from '../../src/server/data-policy.ts';
import { type Access, directory, subjectOf } from '../../src/server/view-directory.ts';
import { projectProfile } from '../../src/server/view-profile.ts';
import type { ViewRequest, ViewResult } from '../../src/view/contracts.ts';

export const period = { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' } as const;
type Release = (result: ViewResult) => void;

// Bind once per synthetic session. The service and the list both release synchronously
// under the final database lock. No browser choice of identity, audience or destination.
export function viewStore(
  handle: object,
  identity: Access,
  profile: CustomerStore,
  lockDirectory: (q: CustomerRequest, send: () => void) => Promise<void>,
) {
  const access = structuredClone(identity);
  const list = directory();
  const card = customerService(profile);
  return async (request: ViewRequest, send: Release, signal: AbortSignal) => {
    let sent = false;
    function release(result: ViewResult) {
      if (sent || signal.aborted) return;
      sent = true;
      send(result);
    }
    if (signal.aborted) return;
    if (request.action === 'directory') {
      const query = {
        version: 1,
        action: 'readPosture',
        mode: 'current',
        period,
        subjects: access.subjects.map(subjectOf),
        // Delivery grants resolve both operational scopes without an internal assessment.
        audience: 'delivery',
        projection: 'detail',
      };
      if (validateRequest(query))
        await lockDirectory(query, () =>
          release(list.page(access, request.cursor) ?? { status: 'unavailable' }),
        );
    }
    if (request.action === 'profile') {
      const scope = list.resolve(access, request.selection);
      if (scope) {
        const audience = scope.deliveryOnly ? 'delivery' : access.audience;
        await card.readPosture(
          handle,
          {
            version: 1,
            action: 'readPosture',
            mode: 'current',
            period: request.period,
            subjects: [subjectOf(scope)],
            audience,
            projection: 'detail',
          },
          (result) => release(projectProfile(result, scope, audience, request.period)),
        );
      }
    }
    if (!sent) release({ status: 'unavailable' });
  };
}
