import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { scriptedTurns } from '../../src/server/view-turn.ts';
import type { ViewRequest, ViewResult } from '../../src/view/contracts.ts';

const chat = randomUUID(),
  hint = randomUUID(),
  other = randomUUID();
function turn(text: string): Extract<ViewRequest, { action: 'turn' }> {
  return { action: 'turn', version: 1, chat, turn: randomUUID(), text };
}
const follow = 'What proof is still missing?';
const technical = 'What is a rollback?';
function session() {
  const seen: string[] = [];
  let permitted = true;
  const dispatch = scriptedTurns((name) => (name === 'Alder Procurement' ? hint : other));
  async function ask(input: ReturnType<typeof turn>) {
    let result: ViewResult | undefined;
    await dispatch(
      input,
      async (id, deliver) => {
        seen.push(id);
        deliver(permitted ? { status: 'complete', delivery: [] } : { status: 'unavailable' });
      },
      (value) => {
        result = value;
      },
      new AbortController().signal,
    );
    return result;
  }
  return {
    ask,
    seen,
    revoke: () => {
      permitted = false;
    },
  };
}
test('explicit workload takes priority, follows up within one chat and clears on general help', async () => {
  const { ask, seen } = session();
  assert.equal((await ask(turn(follow)))?.status, 'needs_detail');
  await ask({ ...turn('What about Alder Engineering?'), hint });
  await ask(turn(follow));
  assert.deepEqual(seen, [other, other]);
  assert.equal((await ask({ ...turn(follow), chat: randomUUID() }))?.status, 'needs_detail');
  assert.match(JSON.stringify(await ask(turn(technical))), /previous working version/);
  assert.equal((await ask(turn(follow)))?.status, 'needs_detail');
  assert.equal((await ask({ ...turn(follow), hint }))?.status, 'needs_detail');
  assert.equal(seen.length, 2);
});
test('replays reauthorize, altered requests conflict, unsupported writes and mixed comparisons do not fetch', async () => {
  const { ask, seen, revoke } = session();
  const request = turn(
    'What changed for Alder Procurement, who runs it and what proof is missing?',
  );
  await ask(request);
  assert.equal((await ask({ ...request, text: 'Accept the evidence' }))?.status, 'blocked');
  revoke();
  assert.equal((await ask(request))?.status, 'unavailable');
  assert.equal((await ask(turn(follow)))?.status, 'needs_detail');
  assert.equal((await ask(turn('Compare Alder with Birch')))?.status, 'unavailable');
  assert.equal((await ask(turn('Accept the evidence')))?.status, 'blocked');
  assert.deepEqual(seen, [hint, hint]);
});
test('cancelled reads do not release or seed later context', async () => {
  const controller = new AbortController();
  const dispatch = scriptedTurns(() => hint);
  await dispatch(
    { ...turn(follow), hint },
    async (_, send) => {
      controller.abort();
      send({ status: 'complete', delivery: [] });
    },
    () => assert.fail(),
    controller.signal,
  );
  await dispatch(
    turn(follow),
    async () => assert.fail(),
    (result) => assert.equal(result.status, 'needs_detail'),
    new AbortController().signal,
  );
});
