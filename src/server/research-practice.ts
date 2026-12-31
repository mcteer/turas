import { shape, validateEnvelope } from './data-policy.ts';
import { handle } from './research-contract.ts';

type PracticeRequest = Readonly<{
  turn: string;
  subject: string | null;
  topic: string;
  version: string;
  urgency: 'routine' | 'latest' | 'security' | 'breaking' | 'deprecated' | 'failure';
}>;
const timestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Filter already scoped retrieval rows again at use. Return only eligible
 * references. Recheck a conflict before relying on either recommendation. */
export function practiceReview(
  request: PracticeRequest,
  rows: readonly unknown[],
  now: number,
  visible: (revision: string) => boolean,
) {
  if (
    !timestamp(now) ||
    !handle(request.turn) ||
    !handle(request.topic) ||
    !(request.subject === null || handle(request.subject)) ||
    !request.version ||
    !Array.isArray(rows) ||
    !validateEnvelope(rows)
  )
    return null;
  const shared = new Set<string>(),
    customer = new Set<string>(),
    positions = new Set<string>();
  const due = new Map<string, { source: string; version: string }>();
  const seen = new Set<string>();
  let research = request.urgency !== 'routine';
  for (const row of rows) {
    if (
      !shape(row, [
        'subject',
        'topic',
        'version',
        'source',
        'revision',
        'state',
        'observed',
        'checked',
        'reviewAfter',
        'position',
      ]) ||
      row.state !== 'active' ||
      row.topic !== request.topic ||
      row.version !== request.version ||
      !(row.subject === null || row.subject === request.subject) ||
      !handle(row.source) ||
      !handle(row.revision) ||
      !visible(row.revision)
    )
      continue;
    seen.add(row.revision);
    if (
      !timestamp(row.observed) ||
      row.observed > now ||
      (row.checked !== null &&
        (!timestamp(row.checked) || row.checked < row.observed || row.checked > now)) ||
      (row.reviewAfter !== null && (!timestamp(row.reviewAfter) || row.reviewAfter <= now)) ||
      now - (row.checked ?? row.observed) > 7 * 86400000 ||
      (row.position !== 'use' && row.position !== 'avoid')
    ) {
      research = true;
      due.set(JSON.stringify([row.source, row.version]), {
        source: row.source,
        version: row.version,
      });
      continue;
    }
    (row.subject === null ? shared : customer).add(row.revision);
    positions.add(row.position);
  }
  if (![...seen].every(visible)) return null;
  const conflict = positions.size > 1;
  return {
    shared: [...shared],
    customer: [...customer],
    conflict,
    research: research || conflict || positions.size === 0,
    due: [...due.values()],
  };
}
