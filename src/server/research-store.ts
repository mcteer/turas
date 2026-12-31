import { type ResearchAttempt, researchRoute } from './research-search.ts';

type Outcome = 'verified' | 'unavailable';

/** One in-process owner per approved fact. The durable ledger must serialize
 * dispatch across processes. Never repeat an ambiguous dispatch here. */
export function investigation(
  current: () => boolean,
  dispatch: (
    provider: ResearchAttempt['provider'],
    previous: readonly ResearchAttempt[],
  ) => Promise<ResearchAttempt['status']>,
) {
  let flight: Promise<Outcome> | undefined;
  async function execute(): Promise<Outcome> {
    const history: ResearchAttempt[] = [];
    while (current()) {
      const provider = researchRoute(history);
      if (provider === 'stop') break;
      const status = await dispatch(provider, Object.freeze(history.slice()));
      history.push(Object.freeze({ provider, status }));
      if (status === 'sufficient') return 'verified';
    }
    return 'unavailable';
  }
  return async (): Promise<Outcome> => {
    if (!current()) return 'unavailable';
    flight ??= Promise.resolve()
      .then(execute)
      .catch(() => 'unavailable' as const);
    const result = await flight;
    return current() ? result : 'unavailable';
  };
}
