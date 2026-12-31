import { isDeepStrictEqual } from 'node:util';
import { shape, validateEnvelope } from './data-policy.ts';
import { handle, type ResearchIntent, researchIntent } from './research-contract.ts';

const identities = [
  'workspace',
  'actor',
  'principal',
  'turn',
  'investigation',
  'projection',
  'revision',
] as const;
export type ResearchScope = Readonly<
  Record<(typeof identities)[number], string> & {
    role: 'Partner' | 'Admin' | 'User';
    subject: string | null;
    workload: string | null;
    purpose: ResearchIntent['kind'];
    audience: 'delivery' | 'internal' | 'public';
    access: number;
    policy: number;
    expires: number;
    named: boolean;
    destinations: readonly ('exa' | 'context')[];
  }
>;

/** Call with the immutable order and a server-resolved grant under the current
 * assignment lock. Cancellation invalidates the grant. Never widen on resume. */
export function authorizeResearch(
  request: ResearchIntent,
  saved: ResearchScope,
  current: unknown,
  now: number,
  destination: 'exa' | 'context',
): boolean {
  if (
    !researchIntent(request) ||
    !validateEnvelope(current) ||
    !shape(current, [
      ...identities,
      'role',
      'subject',
      'workload',
      'purpose',
      'audience',
      'access',
      'policy',
      'expires',
      'named',
      'destinations',
    ]) ||
    !isDeepStrictEqual(saved, current) ||
    !identities.every((key) => handle(saved[key])) ||
    !['Admin', 'User', 'Partner'].includes(saved.role) ||
    ![saved.access, saved.policy, saved.expires].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    now >= saved.expires ||
    saved.purpose !== request.kind ||
    !Array.isArray(saved.destinations) ||
    !saved.destinations.includes(destination) ||
    saved.destinations.length !== 1 ||
    destination !== 'context' ||
    saved.investigation !== request.investigation
  )
    return false;
  if (saved.audience === 'public')
    return (
      saved.named === false &&
      saved.subject === null &&
      saved.workload === null &&
      request.kind !== 'adoption'
    );
  return (
    saved.named === true &&
    handle(saved.subject) &&
    handle(saved.workload) &&
    (saved.audience === 'delivery' || (saved.audience === 'internal' && saved.role !== 'Partner'))
  );
}

/** Resolved by the service from the original order, public fact grants and
 * the locked investigation ledger. Never accept this object from a tool. */
export type SearchApproval = Readonly<{
  scope: ResearchScope;
  intent: ResearchIntent;
  validUntil: number;
  primary: 'none' | 'settled' | 'supported-gap' | 'unavailable';
  approved: boolean;
}>;

export function admitSearch(
  value: unknown,
  approval: SearchApproval | null,
  current: unknown,
  now: number,
) {
  const request = researchIntent(value);
  if (
    !request ||
    approval?.approved !== true ||
    !Number.isSafeInteger(approval.validUntil) ||
    now >= approval.validUntil ||
    !isDeepStrictEqual(request, approval.intent)
  )
    return null;
  const initial = request.action === 'discovery';
  if (
    approval.primary !==
    (initial ? 'none' : request.action === 'read' ? 'settled' : 'supported-gap')
  )
    return null;
  return authorizeResearch(request, approval.scope, current, now, 'context') ? request : null;
}
