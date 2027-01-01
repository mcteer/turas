import { validId } from '../server/data-policy.ts';

type Claim = Readonly<{ window_id: string; lease_generation: number }>;
type ReviewQueue = {
  claim(limit: number): Promise<readonly Claim[]>;
  publish(claim: Claim): Promise<string | null>;
};

/** One bounded tick. Publication rechecks ownership, lease and generation in
 * storage. On an ambiguous reply, let the next tick recover from durable state. */
export async function dispatchReviews(queue: ReviewQueue, limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw RangeError('invalid review limit');
  const batch = await queue.claim(limit);
  if (
    batch.length > limit ||
    batch.some(
      (row) =>
        !validId(row.window_id) ||
        !Number.isSafeInteger(row.lease_generation) ||
        row.lease_generation < 1,
    ) ||
    new Set(batch.map((row) => row.window_id.toLowerCase())).size !== batch.length
  )
    throw Error('invalid review batch');
  let published = 0;
  for (const claim of batch) {
    const receipt = await queue.publish(claim);
    if (receipt === null) continue;
    if (!validId(receipt)) throw Error('invalid review receipt');
    published++;
  }
  return { published, held: batch.length - published };
}
