import { isDeepStrictEqual } from 'node:util';

import { deploymentReport } from '../../scripts/baseline/deployment-report.ts';
import { productionAssignment } from './host/vercel-get.ts';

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
  async function current() {
    const signal = AbortSignal.timeout(15000);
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
    const result = await host.smoke(AbortSignal.timeout(10000)).catch(() => null);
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

type RootRead = (
  url: string,
  options: RequestInit,
) => Promise<Pick<Response, 'status' | 'body' | 'url' | 'redirected' | 'headers'>>;

// An anonymous request must go only to this site's login. Never follow it.
export async function smokeRoot(signal: AbortSignal, read: RootRead = fetch) {
  const root = 'https://www.turas.dev/';
  signal.throwIfAborted();
  const response = await read(root, {
    method: 'GET',
    redirect: 'manual',
    credentials: 'omit',
    signal,
  });
  const stream = response.body?.getReader();
  try {
    const location = response.headers.get('location');
    if (
      response.status !== 303 ||
      response.redirected !== false ||
      response.url !== root ||
      (location !== '/login' && location !== root + 'login') ||
      response.headers.has('www-authenticate') ||
      response.headers.has('set-cookie') ||
      !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(response.headers.get('cache-control') ?? '')
    )
      return false;
    if (!stream) return true;
    const bytes = Buffer.alloc(root.length + 5);
    let used = 0;
    for (;;) {
      const { done, value } = await stream.read();
      signal.throwIfAborted();
      if (done) break;
      if (used + value.length > bytes.length) return false;
      bytes.set(value, used);
      used += value.length;
    }
    const body = bytes.toString('utf8', 0, used);
    return (
      body === '' || body === 'Redirecting...\n' || body === '/login' || body === root + 'login'
    );
  } finally {
    await stream?.cancel().catch(() => undefined);
  }
}

// Serialized into an offline WebKit page. Never insert the response into the live DOM.
export function inspectHome(text: string) {
  const doc = new DOMParser().parseFromString(text, 'text/html');
  const [main] = doc.querySelectorAll('main');
  const body = doc.body.cloneNode(true) as HTMLElement;
  for (const element of body.querySelectorAll('script,style')) element.remove();
  return (
    doc.documentElement.lang === 'en' &&
    doc.querySelectorAll('title').length === 1 &&
    doc.title === 'Turas' &&
    doc.querySelectorAll('main').length === 1 &&
    !doc.querySelector(
      'a, iframe, object, embed, [contenteditable], form[action]:not(.logout[method="post"][action="/session"]), [formaction], main [hidden], main input:not([name="appearance"],[aria-label="Search Chats"]:disabled), main script, main style, main template, main img, #chatAccount, #sections, #historyItems',
    ) &&
    doc.querySelectorAll('textarea').length === 1 &&
    [...main.querySelectorAll('input[name="appearance"]')]
      .map((e) => e.getAttribute('value'))
      .join(',') === 'light,dark,system' &&
    main.querySelectorAll('h1').length === 1 &&
    main.querySelector('h1')?.textContent === 'Turi' &&
    main.querySelectorAll('textarea[aria-label="Message Turi"]').length === 1 &&
    main.querySelectorAll('button[aria-label="Send Message"]:disabled').length === 1 &&
    body.textContent === main.textContent &&
    main.textContent?.replace(/\s/g, '') === 'TurasNewChatNewChatTuriGeneral'
  );
}

/** The protected operator supplies the already verified main CI binding, and
 * separate live permission for this read. Never execute response code or send credentials. */
export async function productionReport(
  source: Binding,
  scope: { teamId: string; projectId: string },
  authorized: () => boolean,
) {
  const binding = Object.freeze({ ...source });
  const project = Object.freeze({ ...scope });
  return receive(binding, {
    authorized,
    current: (signal) => productionAssignment(project, binding, signal),
    async smoke(signal) {
      if (authorized() !== true) return null;
      return smokeRoot(signal);
    },
  });
}

/** Only these aggregate fields may leave the restricted observation store. */
export function telemetry(events: Event[]) {
  const { cycles, interventionRate, ...observability } = measure(events);
  return { analytics: { cycles, interventionRate }, observability };
}
