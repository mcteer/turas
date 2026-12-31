import { id, oracle } from './research-oracle.ts';
export const expansion = {
  receiver: oracle.expansion.receiver,
  cases: oracle.expansion.cases,
  minutes: oracle.expansion.minutes,
  days: oracle.expansion.days,
  need: id(12),
  eligibility: id(13),
  risk: id(14),
  disposition: 'open',
  alternatives: ['no-change', 'enablement', 'integration'],
  windowDays: 30,
  stop: 'Duplicate approval or missing reconciliation',
  verified: false,
};
