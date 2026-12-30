import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Writer } from '../../src/server/data-command.ts';
import { openBudget } from '../../src/server/run-budget.ts';
import { applicationStep, fixtureRoute } from '../../src/server/run-inference.ts';
import type { ReviewTurn } from '../../src/server/run-review.ts';
import { reconcileReview } from '../../src/server/run-review.ts';
import { chargeTurn, turnStore } from '../../src/server/run-store.ts';
import { bindWorker, runTurn } from '../../src/server/run-workflow.ts';

export async function inspectReview() {
  const target = randomUUID();
  const receipt = {
    id: randomUUID(),
    operationId: randomUUID(),
    effectId: target,
    resultKind: 'assessment',
    resultRevisionId: randomUUID(),
    decidedAt: '2026-12-30T00:00:00.000Z',
  };
  const saved = { status: 'committed', receipt };
  for (const value of [
    null,
    { status: 'incomplete' },
    { status: 'unavailable' },
    { status: 'committed', receipt: { ...receipt, effectId: randomUUID() } },
    { ...saved, extra: 'invalid' },
  ]) {
    let calls = 0;
    const result = await reconcileReview(
      target,
      async () => true,
      async () => value,
      async () => {
        calls++;
        return true;
      },
    );
    assert.equal(result, null);
    assert.equal(calls, 0);
  }
  for (const changed of ['approval', 'generation', 'revoked', 'withdrawn', 'replaced', 'intact']) {
    let calls = 0,
      reads = 0,
      active = changed !== 'approval';
    const recovered = await reconcileReview(
      target,
      async () => active,
      async () => {
        reads++;
        if (changed === 'revoked') active = false;
        if (calls && changed === 'withdrawn') return { status: 'unavailable' };
        if (calls && changed === 'replaced')
          return { ...saved, receipt: { ...receipt, operationId: randomUUID() } };
        return saved;
      },
      async () => {
        calls++;
        return changed !== 'generation';
      },
    );
    assert.deepEqual(recovered, changed === 'intact' ? receipt : null);
    const claimed = ['withdrawn', 'replaced', 'intact'].includes(changed);
    assert.equal(reads, changed === 'approval' ? 0 : claimed ? 2 : 1);
    assert.equal(calls, ['approval', 'revoked'].includes(changed) ? 0 : 1);
  }
}

// The killed reviewer committed before it could acknowledge the operation.
// Recovery has read access and a claim, never a business command callback.
export async function inspectRecovery(
  write: Writer,
  ref: ReviewTurn,
  canonicalRequest: string,
  read: () => Promise<unknown>,
) {
  const { capability, chat, turn, target } = ref;
  const current = async () =>
    write(async (client) => {
      const result = await turnStore(client, capability)(chat, turn, {
        action: 'identify',
        canonicalRequest,
      });
      return result.outcome === 'replay';
    });
  const claim = async () =>
    write(async (client) => {
      const result = await turnStore(client, capability)(chat, turn, {
        action: 'resume',
        expected: 1,
      });
      return result.outcome === 'resumed' && result.generation === 2;
    });
  let saved: Awaited<ReturnType<typeof reconcileReview>> = null;
  const remove = bindWorker(async (reference, phase) => {
    if (reference.turn !== turn || reference.generation !== 2) return 'blocked';
    if (phase === 'prepare') {
      saved = await reconcileReview(target, current, read, claim);
      assert.ok(saved);
      assert.equal(await claim(), false);
      return 'ready';
    }
    if (!saved || !(await current())) return 'blocked';
    if (phase === 'dispatch') {
      const started = Date.now();
      let budget = openBudget('account', started);
      for (const revoked of [false, true]) {
        let active = true;
        const slots: string[] = [];
        const step = revoked ? 'withdrawal' : 'synthesis';
        const result = await applicationStep({
          request: {
            owner: 'Turi',
            purpose: 'posture',
            output: 128,
            parts: [
              {
                kind: 'tool',
                classification: 'synthetic',
                tokens: 32,
                approved: true,
                expires: started + 20000,
              },
            ],
          },
          step,
          budget,
          signal: AbortSignal.timeout(5000),
          now: Date.now,
          route: (slot) => (active ? fixtureRoute(slot, started + 20000) : null),
          record: async (phase, route, observation) => {
            if (phase === 'intent') {
              if (!active || !(await current())) return false;
              const latest = await read();
              if (!isDeepStrictEqual(latest, { status: 'committed', receipt: saved })) return false;
            }
            return write(async (client) => {
              const ledger = chargeTurn(client, capability, chat, turn, 2, step);
              if (phase === 'intent') {
                if (route.slot === 'primary') return ledger.reserve([1, 1]);
                const state = await turnStore(client, capability)(chat, turn, { action: 'status' });
                return state.outcome === 'active' && state.generation === 2;
              }
              return ledger.settle(
                route.slot === 'primary' ? 1 : 2,
                observation?.micros ?? 'unknown',
              );
            });
          },
          send: async (route) => {
            slots.push(route.slot);
            if (revoked) active = false;
            return {
              outcome: route.slot === 'primary' ? 'outage' : 'ok',
              model: route.model,
              provider: route.provider,
              attempts: 1,
              micros: 0,
            };
          },
        });
        budget = result.budget;
        assert.deepEqual(slots, revoked ? ['primary'] : ['primary', 'backup']);
        assert.equal(result.status, revoked ? 'blocked' : 'complete');
      }
      return 'verified';
    }
    const last = await read();
    if (!isDeepStrictEqual(last, { status: 'committed', receipt: saved })) return 'blocked';
    const final = await write((client) =>
      turnStore(client, capability)(chat, turn, { action: 'finish', expected: 2 }),
    );
    return final.outcome === 'finished' ? 'finished' : 'blocked';
  });
  try {
    assert.equal(await runTurn({ turn, generation: 2 }), 'finished');
    return saved;
  } finally {
    remove();
  }
}
