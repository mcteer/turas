type Reference = Readonly<{ turn: string; generation: number }>;
type Phase = 'prepare' | 'dispatch' | 'publish';
type Outcome = 'ready' | 'verified' | 'finished' | 'blocked' | 'interrupted';
type Worker = (ref: Reference, phase: Phase) => Promise<Outcome>;

// The isolated step bundle and host have distinct module instances. Only the
// host binds the worker. Credentials, results and prompts never enter replay.
function registry() {
  return globalThis as typeof globalThis & { [key: symbol]: Worker | undefined };
}
export function bindWorker(worker: Worker) {
  const key = Symbol.for('turas.isolated.worker');
  if (registry()[key]) throw Error('already bound');
  registry()[key] = worker;
  return () => {
    if (registry()[key] === worker) delete registry()[key];
  };
}

async function checkpoint(ref: Reference, phase: Phase): Promise<Outcome> {
  'use step';
  const worker = registry()[Symbol.for('turas.isolated.worker')];
  if (!worker) return 'blocked';
  try {
    const result = await worker(Object.freeze(ref), phase);
    if (result === 'interrupted') return result;
    return result ===
      ({ prepare: 'ready', dispatch: 'verified', publish: 'finished' } as const)[phase]
      ? result
      : 'blocked';
  } catch {
    return 'interrupted';
  }
}
checkpoint.maxRetries = 0;

/** On recovery the worker must reconcile the original reservation in storage
 * before any dispatch. Engine replay alone cannot authorize an effect. */
export async function runTurn(ref: Reference): Promise<Outcome> {
  'use workflow';
  if (
    !ref ||
    Object.keys(ref).length !== 2 ||
    typeof ref.turn !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(ref.turn) ||
    !Number.isSafeInteger(ref.generation) ||
    ref.generation < 1
  )
    return 'blocked';
  try {
    const prepared = await checkpoint(ref, 'prepare');
    if (prepared !== 'ready') return prepared;
    const attempted = await checkpoint(ref, 'dispatch');
    if (attempted !== 'verified') return attempted;
    return await checkpoint(ref, 'publish');
  } catch {
    // A worker can die before recording its result. Leave reconciliation
    // to the product ledger instead of sending the provider call again.
    return 'interrupted';
  }
}
