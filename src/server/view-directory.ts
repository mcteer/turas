import { randomUUID } from 'node:crypto';
import { validId, validSubjects } from './data-policy.ts';

export type Scope = {
  label: string;
  customer: string;
  deliveryOnly?: true;
  customerId: string;
  scope: { id: string; revisionId: string };
  track: 'business' | 'engineering';
};
export type Access = {
  workspace: string;
  principal: string;
  actor: string;
  policy: number;
  access: number;
  expires: number;
  audience: 'internal' | 'delivery';
  subjects: readonly Scope[];
};

export function subjectOf({ customerId, scope, track }: Scope) {
  return { customerId, scope, track };
}

// One directory per trusted session. The caller supplies only currently permitted
// labels and revisions under the account lock, never raw browser parameters.
export function directory(size = 20) {
  if (!Number.isInteger(size) || size < 1 || size > 20) throw RangeError('directory page size');
  let generation = '';
  let entries: { group: string; selection: string; cursor: string; subject: Scope }[] = [];
  function refresh(access: Access) {
    const {
      workspace,
      principal,
      actor,
      policy,
      access: revision,
      expires,
      audience,
      subjects,
    } = access;
    const valid =
      [workspace, principal, actor].every(validId) &&
      policy === 1 &&
      Number.isSafeInteger(revision) &&
      revision > 0 &&
      Number.isSafeInteger(expires) &&
      expires > Date.now() &&
      (audience === 'delivery' || audience === 'internal') &&
      subjects.length <= 20 &&
      subjects.every(
        (s) =>
          s.label.trim() && s.label.length <= 180 && s.customer.trim() && s.customer.length <= 180,
      ) &&
      (!subjects.length || validSubjects(subjects.map(subjectOf)));
    if (!valid) {
      generation = '';
      entries = [];
      return false;
    }
    const ordered = subjects.toSorted(
      (a, b) => a.label.localeCompare(b.label, 'en') || a.scope.id.localeCompare(b.scope.id),
    );
    const next = JSON.stringify([workspace, principal, actor, policy, revision, audience, ordered]);
    if (next !== generation) {
      // Match the case-insensitive UUID identity used by validSubjects and PostgreSQL.
      const groups = new Map<string, string>();
      entries = ordered.map((subject) => {
        const key = subject.customerId.toLowerCase();
        const group = groups.get(key) ?? randomUUID();
        groups.set(key, group);
        return {
          group,
          selection: randomUUID(),
          cursor: randomUUID(),
          subject: structuredClone(subject),
        };
      });
      generation = next;
    }
    return true;
  }
  return {
    page(access: Access, cursor?: string) {
      if (!refresh(access)) return null;
      const start = cursor === undefined ? 0 : entries.findIndex((e) => e.cursor === cursor);
      if (start < 0 || start % size !== 0) return null;
      const items = entries.slice(start, start + size).map(({ selection, subject, group }) => ({
        selection,
        label: subject.label,
        customer: subject.customer,
        group,
      }));
      const next = entries[start + size]?.cursor;
      return { status: 'complete' as const, items, ...(next ? { cursor: next } : {}) };
    },
    resolve(access: Access, selection: string) {
      if (!refresh(access)) return null;
      return structuredClone(entries.find((e) => e.selection === selection)?.subject ?? null);
    },
  };
}
