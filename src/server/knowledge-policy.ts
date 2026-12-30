import { validId } from './data-policy.ts';
import type { Audience, Knowledge } from './knowledge-contract.ts';

export type KnowledgeGrant = Readonly<{
  workspace: string;
  principal: string;
  actor: string;
  subject: string;
  role: 'Admin' | 'User' | 'Partner';
  policy: number;
  access: number;
  expires: number;
  audiences: readonly Audience[];
  permissions: readonly Knowledge['action'][];
}>;

/** Compare the captured ceiling with freshly locked membership and assignment.
 * The server resolves both grants independently of the untrusted message. */
export function authorizeKnowledge(
  request: Knowledge,
  saved: KnowledgeGrant,
  current: KnowledgeGrant | null,
  now: number,
) {
  if (
    !current ||
    !Number.isFinite(now) ||
    !['Admin', 'User', 'Partner'].includes(current.role) ||
    ![current.workspace, current.principal, current.actor, current.subject].every(validId) ||
    saved.workspace !== current.workspace ||
    saved.actor !== current.actor ||
    saved.principal !== current.principal ||
    saved.role !== current.role ||
    saved.subject !== current.subject ||
    request.subject !== current.subject ||
    saved.policy !== current.policy ||
    saved.access !== current.access ||
    !current.audiences.every(
      (a) => saved.audiences.includes(a) && ['shared', 'delivery', 'internal'].includes(a),
    ) ||
    !saved.audiences.every((a) => current.audiences.includes(a)) ||
    (current.role === 'Partner' && current.audiences.includes('internal')) ||
    ![current.policy, current.access].every((v) => Number.isSafeInteger(v) && v > 0)
  )
    return false;
  if (['list', 'inspect', 'decide'].includes(request.action) && current.role !== 'Admin')
    return false;
  if ('audience' in request && current.role === 'Partner' && request.audience !== 'delivery')
    return false;
  return [saved, current].every(
    (g) =>
      Number.isSafeInteger(g.expires) &&
      g.expires > now &&
      g.permissions.includes(request.action) &&
      g.audiences.length > 0 &&
      (!('audience' in request) || g.audiences.includes(request.audience)),
  );
}
