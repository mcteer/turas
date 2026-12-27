import { report } from '../../scripts/baseline/command.ts';
import { claimJob } from '../server/operation.ts';
import { settings } from '../server/settings.ts';

type Attempt = { status: 'idle' | 'refused' | 'completed' | 'incomplete' };

/** Run at most one admitted job. An incomplete attempt requires receipt reconciliation, not replay. */
export async function runWorker(handle?: unknown, shutdown?: AbortSignal): Promise<Attempt> {
  if (handle === undefined) {
    settings('idle');
    return { status: 'idle' };
  }
  const job = claimJob(handle);
  if (!job) return { status: 'refused' };
  if (shutdown?.aborted) return { status: 'incomplete' };

  const stop = new AbortController();
  const cancel = () => stop.abort();
  const timer = setTimeout(cancel, 30_000);
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  shutdown?.addEventListener('abort', cancel, { once: true });
  try {
    const { signal } = stop;
    const interrupted = new Promise<'interrupted'>((resolve) => {
      signal.addEventListener('abort', () => resolve('interrupted'), { once: true });
    });
    // Observe late job failures even when cancellation wins the race. The job
    // can ignore the signal, so waiting for it here could prevent shutdown.
    const outcome = job(signal).then(
      () => 'completed' as const,
      () => 'failed' as const,
    );
    const result = await Promise.race([outcome, interrupted]);
    return { status: signal.aborted || result !== 'completed' ? 'incomplete' : 'completed' };
  } catch {
    // A job failure may contain private details and cannot prove whether a write committed.
    return { status: 'incomplete' };
  } finally {
    clearTimeout(timer);
    shutdown?.removeEventListener('abort', cancel);
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

// The public CLI has no job submission interface. Only an internal caller can supply a capability.
if (import.meta.main) {
  if (process.argv.length !== 2) {
    report('BASE02', 'worker', 2, 'run the worker without arguments');
  } else {
    const attempt = await runWorker();
    console.log(attempt.status);
    report('BASE02', 'worker', attempt.status === 'idle' ? 0 : 1);
  }
}
