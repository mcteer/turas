import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createAgent, loadAgent } from 'eve/experimental/agent';
import { openBudget, reserve, settle } from '../../src/server/run-budget.ts';
import {
  coordinate,
  type Order,
  withChild,
  withCoordinator,
} from '../../src/server/run-children.ts';
import { withInference } from '../../src/server/run-inference.ts';
import { researchExercise } from '../integration/research-turn.ts';

// Compile each declared child as an isolated context. It has no parent tools,
// conversation history, model key or route outside its reserved synthetic calls.
export async function inspectRoles(expand = false) {
  const staged: ('best-practices' | 'solution-builder')[] = [];
  if (existsSync('agent/subagents/best-practices')) staged.push('best-practices');
  if (existsSync('agent/subagents/solution-builder')) staged.push('solution-builder');
  if (expand) assert.equal(staged.length, 2);
  const sessionId = randomUUID();
  const signal = AbortSignal.timeout(15000);
  const parentTurn = { budget: openBudget('research', Date.now()) };
  const grant = {
    root: randomUUID(),
    workspace: randomUUID(),
    actor: randomUUID(),
    subject: randomUUID(),
    revision: randomUUID(),
    purpose: 'fixture',
    audience: 'internal',
    generation: 1,
    expires: parentTurn.budget.started + 15000,
  } as const;
  const current = () => !signal.aborted;
  const exercise = researchExercise(current, false, parentTurn);
  function charge(id: string, phase: 'reserve' | 'settle' | 'unknown') {
    const next =
      phase === 'reserve'
        ? reserve(parentTurn.budget, id, [1], 0, Date.now())
        : settle(parentTurn.budget, id, 1, phase === 'unknown' ? 'unknown' : 0);
    if (!next) return false;
    parentTurn.budget = next;
    return true;
  }
  const dispatch = coordinate(
    grant,
    Date.now,
    current,
    async ({ owner, revision }, deadline) => {
      const stop = AbortSignal.any([signal, deadline]);
      const child = createAgent(await loadAgent(`./agent/subagents/${owner}`), {
        capabilities: { requestInput: false },
      });
      try {
        const learning = owner === 'best-practices';
        if (learning && !charge('governed-learning', 'reserve')) return null;
        const childSession = randomUUID();
        const result = await withChild(
          owner,
          stop,
          async () => charge(owner, 'reserve') && exercise.execute(owner),
          () =>
            child.run('Inspect synthetic coverage.', {
              sessionId: childSession,
              deliveryId: randomUUID(),
              signal: stop,
            }),
        );
        const snapshot = await child.session(childSession).snapshot();
        const actions = snapshot.events.flatMap((event) =>
          event.type === 'call.requested' ? [event.data.capability.name] : [],
        );
        assert.deepEqual(actions, learning ? ['governed-learning'] : []);
        assert.equal(
          snapshot.events.filter((event) => event.type === 'model.started').length,
          learning ? 2 : 1,
        );
        assert.equal(snapshot.pending.length, 0);
        if (learning && !charge('governed-learning', 'settle')) return null;
        if (result.status !== 'completed' || result.reply !== 'fixture' || !charge(owner, 'settle'))
          return null;
        return { owner, revision, coverage: 'fixture', outcome: 'complete' };
      } finally {
        await child.close();
      }
    },
    undefined,
    staged,
  );
  const work = (owner: Order['owner']) =>
    dispatch(
      { ...grant, owner, intent: 'inspect', tools: ['read'], output: 'coverage', attempts: 1 },
      [],
    );
  const parent = createAgent(await loadAgent('./agent'), { capabilities: { requestInput: false } });
  const text = expand ? 'Evaluate the controlled expansion.' : 'Check the controlled work order.';
  try {
    const response = await withCoordinator(
      sessionId,
      signal,
      async () => {
        const [a, b, c] = await Promise.all([
          work('customer-recon'),
          work('product-capabilities'),
          work('customer-recon'),
        ]);
        if (!a || !b || a !== c) return false;
        for (const owner of staged) if (!(await work(owner))) return false;
        if (!expand) return true;
        const decision = exercise.advice();
        return decision?.laborSaved === 0 && decision.recommendation === 'test-enablement';
      },
      () =>
        withInference(
          text,
          signal,
          async (phase, step) => charge(`root-${step}`, phase),
          () => parent.run(text, { sessionId, deliveryId: randomUUID(), signal }),
        ),
      staged,
    );
    assert.equal(response.status, 'completed');
    assert.equal(response.reply, 'verified');
    const { events } = await parent.session(sessionId).snapshot();
    const requested = events.flatMap((event) =>
      event.type === 'call.requested' ? [event.data.capability.name] : [],
    );
    assert.deepEqual(requested, expand ? ['product-expansion', 'coordinate'] : ['coordinate']);
    assert.equal(exercise.checked.size, 2 + staged.length);
    const { budget } = parentTurn;
    assert.equal(budget.research, 2);
    assert.deepEqual(
      budget.attempts.map((a) => a.step).sort(),
      [
        'customer-recon',
        'product-capabilities',
        'lookup-1',
        'lookup-2',
        'root-1',
        'root-2',
        ...staged,
        ...(staged.includes('best-practices') ? ['governed-learning'] : []),
        ...(expand ? ['root-3'] : []),
      ].sort(),
    );
    assert.ok(budget.attempts.every((a) => a.charge === 0));
  } finally {
    await parent.close();
  }
}
