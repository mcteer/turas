import { createHash } from 'node:crypto';

type Job = (signal: AbortSignal) => Promise<void>;
const pending = new WeakMap<object, Job>();

/** Bind an already admitted job inside the worker process. Never deserialize a job or its authority. */
export function createRunHandle(job: Job): object {
  const handle = Object.freeze({});
  pending.set(handle, job);
  return handle;
}

/** Claim synchronously before dispatch so concurrent calls and copied handles cannot replay a job. */
export function claimJob(handle: unknown): Job | undefined {
  if (handle === null || typeof handle !== 'object') return undefined;
  const job = pending.get(handle);
  pending.delete(handle);
  return job;
}

type SampleKey = Readonly<{
  run: string;
  workspace: string;
  sample: string;
  generation: number;
  fileId: string;
  digest: string;
}>;

/** Resolved by the trusted caller from verified identity, assignment and file bindings. */
export type ReadBinding = SampleKey & Readonly<{ actor: string; assignmentRevision: number }>;
export type ProcessedSample = SampleKey & Readonly<{ status: 'processed'; byteCount: number }>;
export type ReadAdapter = {
  authorize(key: ReadBinding): Promise<boolean>;
  lookup(key: ReadBinding): Promise<ProcessedSample | null>;
  read(key: ReadBinding): Buffer;
  verify(key: ReadBinding): void;
};

const unavailable = Object.freeze({ status: 'unavailable' } as const);
export type ScopedResult =
  typeof unavailable | { status: 'processed'; byteCount: number; bytes: Buffer };

/** No distinction between absent, unauthorized, stale and failed reads at the delivery boundary. */
export async function readScoped(
  binding: ReadBinding,
  adapter: ReadAdapter,
): Promise<ScopedResult> {
  try {
    const key = Object.freeze({ ...binding });
    if ((await adapter.authorize(key)) !== true) return unavailable;
    const row = await adapter.lookup(key);
    if (
      row?.status !== 'processed' ||
      row.run !== key.run ||
      row.workspace !== key.workspace ||
      row.sample !== key.sample ||
      row.generation !== key.generation ||
      row.fileId !== key.fileId ||
      row.digest !== key.digest
    )
      return unavailable;
    const { byteCount } = row;
    if ((await adapter.authorize(key)) !== true) return unavailable;
    const bytes = Buffer.from(adapter.read(key));
    if (
      bytes.length !== byteCount ||
      createHash('sha256').update(bytes).digest('hex') !== key.digest
    )
      return unavailable;
    if ((await adapter.authorize(key)) !== true) return unavailable;
    // Never await another remote operation after the final assignment snapshot.
    // Reject accidentally async verification rather than releasing before it completes.
    if (adapter.verify(key) !== undefined) return unavailable;
    return { status: 'processed', byteCount, bytes };
  } catch {
    return unavailable;
  }
}
