import {
  type CustomerRequest,
  type CustomerStore,
  customerService,
} from '../../src/server/data-customer.ts';
import { validateRequest } from '../../src/server/data-policy.ts';
import { deliverySkill, type RunMessage } from '../../src/server/run-session.ts';
import { type Access, directory, subjectOf } from '../../src/server/view-directory.ts';
import { directoryIndicators, projectProfile } from '../../src/server/view-profile.ts';
import { scriptedTurns } from '../../src/server/view-turn.ts';
import type { ViewRequest, ViewResult } from '../../src/view/contracts.ts';
import type { sessionFor } from './run-postgres.ts';
import { delayed, type RunReader } from './run-progress.ts';

export const period = { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' } as const;
type Release = (result: ViewResult) => void;

// Bind once per synthetic session. The service and the list both release synchronously
// under the final database lock. No browser choice of identity, audience or destination.
export function viewStore(
  handle: object,
  identity: Access,
  profile: CustomerStore,
  conversation: CustomerStore,
  lockDirectory: (q: CustomerRequest, send: () => void) => Promise<void>,
  bind?: ReturnType<typeof sessionFor>,
  delivery?: ReturnType<typeof import('./delivery-postgres.ts').deliveryReader>,
) {
  const access = structuredClone(identity);
  const list = directory();
  const card = customerService(profile);
  const chat = customerService(conversation);
  const dispatch = scriptedTurns((label) => {
    const candidates = list.page(access)?.items.filter((item) => item.label === label);
    return candidates?.length === 1 ? candidates[0].selection : undefined;
  });
  const read = async (
    request: ViewRequest | Extract<RunMessage, { action: 'start' }>,
    send: Release,
    signal: AbortSignal,
  ) => {
    let sent = false;
    function release(result: ViewResult) {
      if (sent || signal.aborted) return;
      sent = true;
      send(result);
    }
    if (signal.aborted) return;
    if (
      delivery &&
      (request.action === 'engagements' ||
        request.action === 'reviewTarget' ||
        request.action === 'engagement' ||
        request.action === 'coverage' ||
        request.action === 'report' ||
        request.action === 'transfer' ||
        request.action === 'outcome' ||
        request.action === 'saveEntry' ||
        request.action === 'rememberList')
    ) {
      const tiles = list.page(access)?.items;
      const review =
        (request.action === 'saveEntry' ||
          request.action === 'report' ||
          request.action === 'transfer' ||
          request.action === 'outcome' ||
          request.action === 'coverage') &&
        request.review
          ? bind?.(access, list, async () => {
              throw Error('no posture in entry review');
            })?.bindEntry
          : undefined;
      if (tiles)
        await delivery(request, tiles, (id) => list.resolve(access, id), release, signal, review);
    }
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
      const internal = access.subjects.filter((s) => !s.deliveryOnly);
      // A stage is released only under the current assessment lock for that
      // account. Never request an internal posture for delivery-only work.
      if (
        request.assessed &&
        access.audience === 'internal' &&
        internal.length &&
        access.subjects.every((s) => s.customerId === internal[0].customerId)
      ) {
        await card.readPosture(
          handle,
          {
            version: 1,
            action: 'readPosture',
            mode: 'current',
            period,
            subjects: internal.map(subjectOf),
            audience: 'internal',
            projection: 'detail',
          },
          (result) => {
            const page = list.page(access, request.cursor);
            const items = result.items;
            if (
              !page ||
              !Array.isArray(items) ||
              items.length !== internal.length ||
              !['complete', 'partial'].includes(result.status)
            )
              return release({ status: 'unavailable' });
            release({
              ...page,
              items: page.items.map((tile) => {
                const scope = list.resolve(access, tile.selection);
                if (!scope || scope.deliveryOnly) return tile;
                const indicators = directoryIndicators(result, scope, period);
                return indicators ? { ...tile, ...indicators } : tile;
              }),
            });
          },
        );
      } else if (validateRequest(query))
        await lockDirectory(query, () =>
          release(list.page(access, request.cursor) ?? { status: 'unavailable' }),
        );
    }
    async function posture(selection: string, sendResult: Release) {
      const scope = list.resolve(access, selection);
      if (!scope) return sendResult({ status: 'unavailable' });
      const skill = request.action === 'start' ? deliverySkill(request.text) : null;
      if (skill) {
        const tiles = list.page(access)?.items;
        if (!tiles || !delivery) return sendResult({ status: 'unavailable' });
        return delivery(
          { action: 'explain', skill, profile: selection },
          tiles,
          (id) => list.resolve(access, id),
          sendResult,
          signal,
        );
      }
      const audience = scope.deliveryOnly ? 'delivery' : access.audience;
      const isChat = request.action === 'turn' || request.action === 'start';
      const range = request.action === 'profile' ? request.period : period;
      await (isChat ? chat : card).readPosture(
        handle,
        {
          version: 1,
          action: 'readPosture',
          mode: 'current',
          period: range,
          subjects: [subjectOf(scope)],
          audience,
          projection: isChat ? 'brief' : 'detail',
        },
        (result) => sendResult(projectProfile(result, scope, audience, range)),
      );
    }
    if (request.action === 'start') await bind?.(access, list, posture)?.(request, release, signal);
    if (request.action === 'profile') {
      if (request.tab === 'Engagements' && delivery) {
        // Resolve inside this session, then let the delivery reader lock
        // and authorize only this workload. Never return portfolio filters.
        const tiles = list.page(access)?.items.filter((t) => t.selection === request.selection);
        if (tiles?.length === 1)
          await delivery(
            { action: 'profileEngagements', profile: request.selection },
            tiles,
            (id) => list.resolve(access, id),
            release,
            signal,
          );
      } else await posture(request.selection, release);
    }
    if (request.action === 'turn') await dispatch(request, posture, release, signal);
    if (!sent) release({ status: 'unavailable' });
  };
  const run: RunReader = async (input, release, signal) => {
    if (input.action === 'start' && !delayed(input)) return read(input, release, signal);
    if (signal.aborted) return;
    const reader = bind?.(access, list, async () => {
      throw Error('no posture in progress');
    });
    const answer = await reader?.inspect(input);
    if (!signal.aborted) release(answer ?? { status: 'unavailable' });
  };
  return Object.assign(read, { run });
}
