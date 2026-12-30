import { createHash } from 'node:crypto';
import { validId } from '../server/data-policy.ts';
import { model, vectorOK } from '../server/knowledge-jobs.ts';

export type Job = Readonly<{
  workspace: string;
  generation: string;
  passage: string;
  source: string;
  epoch: number;
  policy: number;
  fence: number;
  digest: string;
  destination: 'isolated';
  text: string;
  until: number;
}>;
export type Outcome =
  | { kind: 'unknown' | 'transient' | 'permanent' }
  | { kind: 'success'; vector: number[]; receipt: string; micros: number | null };
export type Port = {
  claim(): Promise<Job | null>;
  intent(job: Job): Promise<string | null>;
  settle(job: Job, id: string, result: Outcome): Promise<boolean>;
  send(
    text: string,
    signal: AbortSignal,
  ): Promise<
    | { kind: 'transient' | 'permanent' }
    | { kind: 'success'; model: string; vector: number[]; receipt: string; micros: number | null }
  >;
};

/** Singletons avoid any assumption about provider ordering. The durable port
 * checks scope and budget at intent and checks the fence again on settlement. */
export async function dispatch(
  port: Port,
  clock: () => number,
  signal: AbortSignal,
  limit: number,
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) throw Error('invalid batch');
  let remaining = limit;
  async function drain() {
    while (!signal.aborted && remaining-- > 0) {
      const job = await port.claim();
      if (!job) return;
      if (
        job.destination !== 'isolated' ||
        !job.text ||
        job.text.length > 4000 ||
        createHash('sha256').update(job.text).digest('hex') !== job.digest ||
        !Number.isSafeInteger(job.until) ||
        !(job.until > clock()) ||
        signal.aborted
      )
        continue;
      const id = await port.intent(job);
      if (!id) continue;
      const ms = Math.min(10000, job.until - clock());
      let result: Outcome = { kind: 'unknown' };
      if (Number.isSafeInteger(ms) && ms > 0 && !signal.aborted) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
        const { promise, reject } = Promise.withResolvers<never>();
        const stop = () => reject(Error('embedding deadline'));
        deadline.addEventListener('abort', stop, { once: true });
        try {
          const reply = await Promise.race([port.send(job.text, deadline), promise]);
          if (!deadline.aborted && clock() < job.until) {
            if (reply.kind === 'success') {
              const { receipt, micros, vector } = reply;
              if (
                reply.model === model &&
                validId(receipt) &&
                vectorOK(vector) &&
                (micros === null || (Number.isSafeInteger(micros) && micros >= 0))
              )
                result = { kind: 'success', receipt, micros, vector };
            } else if (reply.kind === 'transient' || reply.kind === 'permanent')
              result = { kind: reply.kind };
          }
        } catch {
          // The provider may have accepted the dispatch. Require reconciliation.
        } finally {
          deadline.removeEventListener('abort', stop);
        }
      }
      await port.settle(job, id, result);
    }
  }
  await Promise.all([drain(), drain()]);
}
