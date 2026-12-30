import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { discovery, keywordFallback } from '../../src/server/run-retrieval.ts';

export async function inspectRetrieval() {
  const seen = new Set<string>();
  const counts: number[] = [];
  for (const model of ['primary', 'backup'] as const) {
    for (const caseName of ['sufficient', 'gap', 'outage', 'prohibited'] as const) {
      const events: string[] = [];
      const id = randomUUID();
      const scope = randomUUID();
      const allowed = () => caseName !== 'prohibited';
      const check = discovery(scope, allowed, async (provider, text) => {
        events.push(provider);
        assert.equal(text, 'Which public versions support rollback?');
        return {
          id,
          status: provider === 'context' ? 'sufficient' : caseName,
          impact: caseName === 'gap' ? 'compatibility' : undefined,
        };
      });
      for (let i = 0; i < 2; i++) {
        const result = await check(model, 'Which public versions support rollback?');
        assert.equal(result.outcome, 'blocked');
        assert.equal(result.reason, 'research-unavailable');
        assert.equal(result.route, model);
        assert.ok(!seen.has(result.risk));
        seen.add(result.risk);
      }
      const before = events.length;
      assert.equal((await check(model, 'private query')).outcome, 'blocked');
      assert.equal(events.length, before);
      assert.deepEqual(
        events,
        caseName === 'prohibited'
          ? []
          : caseName === 'sufficient'
            ? ['exa', 'exa']
            : ['exa', 'context', 'exa'],
      );
      counts.push(events.filter((name) => name === 'context').length);
    }
  }
  assert.deepEqual(counts, [0, 1, 1, 0, 0, 1, 1, 0]);
  const scope = randomUUID(),
    key = randomUUID();
  let permitted = true;
  const retrieve = keywordFallback(scope, () => permitted);
  const rows = [
    { scope, generation: 2, key, match: 'keyword' as const },
    { scope: randomUUID(), generation: 2, key: randomUUID(), match: 'exact' as const },
    { scope, generation: 1, key: randomUUID(), match: 'keyword' as const },
  ];
  assert.deepEqual(retrieve(rows, 2), { keys: [key], semantic: false, retry: true });
  assert.deepEqual(retrieve(rows, 2), { keys: [key], semantic: false, retry: false });
  permitted = false;
  assert.equal(retrieve(rows, 2), null);
  return counts;
}
