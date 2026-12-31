import { isDeepStrictEqual } from 'node:util';
import { authorizeDelivery, type DeliveryGrant, type DeliveryRequest } from './delivery-policy.ts';

const bands = ['On Track', 'At Risk', 'Blocked'] as const;
type Health = (typeof bands)[number];
type Row = Readonly<{
  selection: string;
  customer: string;
  title: string;
  team: 'Partner' | 'FDE';
  lead: string;
  health: Health | null;
  percent: number | null;
  day: string | null;
  summary: string;
}>;
export type ListCandidate = { request: DeliveryRequest; grant: DeliveryGrant; row: Row };
export type ListFilter = {
  search: string;
  team: 'All' | Row['team'];
  tab: Health | 'All' | 'My Engagements';
  sort: 'customer' | 'status' | 'progress' | 'date';
  direction: 1 | -1;
};

/** The repository supplies active, field-projected rows for one principal under the account lock. */
export function engagementList(records: readonly ListCandidate[], filter: ListFilter, now: number) {
  const counts = { All: 0, 'On Track': 0, 'At Risk': 0, Blocked: 0, 'My Engagements': 0 };
  const term = filter.search.trim().toLowerCase();
  let asOf: string | null = null;
  const rows: Row[] = [];
  const visible = new Map<string, { row: Row; assigned: boolean } | null>();
  for (const { row, request, grant } of records) {
    if (
      request.action !== 'read' ||
      request.audience !== 'delivery' ||
      !authorizeDelivery(grant, request, now)
    )
      continue;
    const key = [request.workspace, request.customer, request.engagement].join('/').toLowerCase();
    const previous = visible.get(key);
    // A conflicting projection is unsafe even when each workload alone was permitted.
    if (previous === null || (previous && !isDeepStrictEqual(previous.row, row)))
      visible.set(key, null);
    else visible.set(key, { row, assigned: grant.assigned || previous?.assigned === true });
  }
  for (const item of visible.values()) {
    if (!item) continue;
    const { row, assigned } = item;
    if (row.day && (!asOf || row.day > asOf)) asOf = row.day;
    if (filter.team !== 'All' && row.team !== filter.team) continue;
    if (![row.customer, row.title, row.lead, row.team].join(' ').toLowerCase().includes(term))
      continue;
    counts.All++;
    if (row.health) counts[row.health]++;
    if (assigned) counts['My Engagements']++;
    if (
      filter.tab === 'All' ||
      filter.tab === row.health ||
      (filter.tab === 'My Engagements' && assigned)
    )
      rows.push(row);
  }
  const value = (row: Row) => {
    switch (filter.sort) {
      case 'customer':
        return row.customer;
      case 'status':
        return row.health === null ? null : bands.indexOf(row.health);
      case 'date':
        return row.day;
      case 'progress':
        return row.percent;
    }
  };
  rows.sort((a, b) => {
    const x = value(a),
      y = value(b);
    if (x === null && y !== null) return 1;
    if (y === null && x !== null) return -1;
    const order =
      typeof x === 'number' && typeof y === 'number'
        ? x - y
        : typeof x === 'string' && typeof y === 'string'
          ? x.localeCompare(y, 'en')
          : 0;
    return order * filter.direction || a.selection.localeCompare(b.selection, 'en');
  });
  return { rows, counts, asOf };
}
