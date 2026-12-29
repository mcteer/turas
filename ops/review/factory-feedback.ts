import { isDeepStrictEqual } from 'node:util';
import { deploymentReport } from '../../scripts/baseline/deployment-report.ts';

type Binding = { project: string; revision: string; deployment: string };
type Reader = {
  current(signal: AbortSignal): Promise<
    | (Binding & {
        target: string;
        assigned: boolean;
        ready: boolean;
        main: boolean;
        observedAt: number;
      })
    | null
  >;
  authorized(): boolean;
  // Bound separately to the exact immutable origin, with no credentials or redirects.
  smoke(signal: AbortSignal): Promise<boolean | null>;
};

/** The operator runs this from the pinned released tree. Assignment must remain current. */
export async function receive(binding: Binding, host: Reader) {
  const unavailable = { state: 'unavailable' } as const;
  const signal = AbortSignal.timeout(10000);
  async function current() {
    if (signal.aborted || host.authorized() !== true) return null;
    const d = await host.current(signal);
    if (
      d?.target !== 'production' ||
      d.project !== binding.project ||
      d.deployment !== binding.deployment ||
      d.revision !== binding.revision ||
      d.main !== true ||
      d.ready !== true ||
      d.assigned !== true ||
      signal.aborted ||
      host.authorized() !== true
    )
      return null;
    return d;
  }
  try {
    if (
      !/^prj_[\w-]+$/.test(binding.project) ||
      !/^dpl_[\w-]+$/.test(binding.deployment) ||
      !/^[a-f0-9]{40}$/.test(binding.revision) ||
      !(await current())
    )
      return unavailable;
    const result = await host.smoke(signal).catch(() => null);
    const d = await current();
    if (!d) return unavailable;
    return deploymentReport(binding, {
      version: 1,
      deployment: d.deployment,
      revision: d.revision,
      ready: true,
      assigned: true,
      observedAt: d.observedAt,
      smoke: result === true ? 'passed' : result === false ? 'failed' : 'unavailable',
    });
  } catch {
    return unavailable;
  }
}

type Event = {
  id: string;
  manual: boolean;
  interrupted: number | null;
  recovered: number | null;
  effects: number;
  injected: number;
  denied: number;
  unchangedCalls: number;
};
/** Private normalized counts only. One completed summary per cycle and destination. */
export function measure(events: Event[]) {
  const unique = new Map<string, Event>();
  let interventions = 0,
    duplicates = 0,
    failures = 0,
    blocked = 0,
    unchangedCalls = 0;
  const recoverySeconds: number[] = [];
  const count = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  for (const event of events) {
    const {
      id,
      manual,
      interrupted,
      recovered,
      effects,
      injected,
      denied,
      unchangedCalls: calls,
    } = event;
    if (
      !isDeepStrictEqual(event, {
        id,
        manual,
        interrupted,
        recovered,
        effects,
        injected,
        denied,
        unchangedCalls: calls,
      }) ||
      typeof id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(id) ||
      typeof manual !== 'boolean' ||
      ![effects, injected, denied, calls].every(count) ||
      denied > injected ||
      (interrupted !== null && !count(interrupted)) ||
      (recovered !== null &&
        (!count(recovered) || interrupted === null || recovered < interrupted)) ||
      (unique.has(id) && !isDeepStrictEqual(unique.get(id), event))
    )
      throw Error('Invalid measurement');
    if (unique.has(id)) continue;
    unique.set(id, event);
    if (interrupted !== null && recovered !== null)
      recoverySeconds.push((recovered - interrupted) / 1000);
    interventions += Number(manual);
    duplicates += Math.max(0, effects - 1);
    failures += injected;
    blocked += denied;
    unchangedCalls += calls;
  }
  const cycles = unique.size;
  return {
    cycles,
    interventionRate: cycles ? interventions / cycles : null,
    recoverySeconds,
    duplicates,
    containment: failures ? blocked / failures : null,
    unchangedCalls,
  };
}
