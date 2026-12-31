import { releaseKnowledge } from '../../src/server/knowledge-delivery.ts';
import { id } from './research-oracle.ts';
import { requireCondition as ensure } from './run.ts';

/** Neither the current check nor the prior lookup may wait for the other. */
export async function inspectLearning() {
  const query = { turn: id(1), scope: id(2), version: '1.2.0', solution: true, urgent: false };
  let loading = false;
  let concurrent = false;
  const work = releaseKnowledge(query, {
    clock: () => 100,
    authorized: () => true,
    discover: async () => {
      await Promise.resolve();
      concurrent = loading;
      return { turn: query.turn, scope: query.scope, checked: 100, complete: true };
    },
    load: async () => {
      loading = true;
      return [];
    },
  });
  ensure((await work).status === 'partial' && concurrent);
}
