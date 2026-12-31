import { instant } from './data-policy.ts';
import { calendarDay } from './delivery-command.ts';

/** Use the transfer's local calendar date. Adding elapsed hours instead would shift due dates across DST. */
export function reviewDates(transferred: string, zone: string) {
  if (!instant(transferred) || !zone) throw RangeError('invalid transfer');
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    calendar: 'iso8601',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(transferred));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const localDay = [values.year, values.month, values.day].join('-');
  if (!calendarDay(localDay)) throw RangeError('invalid local date');
  return [30, 90].map((offset) => {
    const cursor = new Date(localDay);
    cursor.setUTCDate(cursor.getUTCDate() + offset);
    const day = cursor.toISOString().slice(0, 10);
    if (!calendarDay(day)) throw RangeError('invalid due date');
    return day;
  });
}

/** All three dates must use the original transfer zone. A dispatch receipt is not a review. */
export function windowState(
  due: string,
  today: string,
  replaced: string | null,
  reviewed: boolean,
) {
  if (!calendarDay(due) || !calendarDay(today) || (replaced !== null && !calendarDay(replaced)))
    throw RangeError('invalid window');
  if (replaced !== null && replaced <= today && replaced < due) return 'superseded';
  if (today < due) return 'scheduled';
  if (reviewed) return 'reviewed';
  return today === due ? 'due' : 'overdue';
}
