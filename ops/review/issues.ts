import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import type { openRecords, Proof } from './records.ts';

type Target = {
  ownerId: number;
  repositoryId: number;
  repository: string;
  audience: string;
  sender: number;
};
export type Fields = {
  title: string;
  reference: string;
  impact: string;
  behavior: string;
  check: string;
  role: string;
};
type Item = {
  id: string;
  version: number;
  material: string;
  status: string;
  authorized: boolean;
  actionable: boolean;
  sensitive: boolean;
  granted: boolean;
  target: Target | null;
  fields: Fields;
};
type Issue = {
  repositoryId: number;
  number: number;
  issueId: number;
  sender: number;
  open: boolean;
  fields: Fields;
};
export type IssuePorts = {
  mode: 'controlled';
  records: ReturnType<typeof openRecords>;
  lock<T>(id: string, work: () => Promise<T>): Promise<T>;
  current(id: string): Promise<Item>;
  approved(id: string, fields: Fields): boolean;
  destination(): Promise<Target & { visibility: string; scope: string; active: boolean }>;
  readback(repositoryId: number, id: string): Promise<{ complete: boolean; issues: Issue[] }>;
  create(repositoryId: number, fields: Fields): Promise<unknown>;
  update(repositoryId: number, number: number, fields: Fields): Promise<unknown>;
};
export type Delivery = {
  state: 'pending' | 'blocked' | 'uncertain' | 'linked';
  reason: string;
  number?: number;
};
const hash = (...v: unknown[]) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const hex = (v: string) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const positive = (v: number) => Number.isSafeInteger(v) && v > 0 && v < Number.MAX_SAFE_INTEGER;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Private routing unavailable');
}
function validate(id: string, f: Fields, p: IssuePorts) {
  const { title, reference, impact, behavior, check: acceptance, role } = f;
  check(
    same(f, { title, reference, impact, behavior, check: acceptance, role }) && reference === id,
  );
  // Exact, independently reviewed copy is mandatory. Do not render links,
  // mentions, paths, multiline Markdown or unapproved extra fields.
  check(
    [title, impact, behavior, acceptance, role].every(
      (v) =>
        typeof v === 'string' &&
        v.trim() &&
        v.length <= 512 &&
        /^[\p{L}\p{N} ,.'’():;!?-]+$/u.test(v) &&
        !/(?:design-references|customer-\d|raw report)/i.test(v),
    ),
  );
  check(p.approved(id, structuredClone(f)) === true);
}
const max = Number.MAX_SAFE_INTEGER;
/** The lock covers the authoritative queue and delivery history. No live
 * transport can be selected by the candidate. Only readback settles a write. */
export async function deliverIssue(id: string, p: IssuePorts): Promise<Delivery> {
  let uncertain = false;
  try {
    check(hex(id) && p.mode === 'controlled');
    return await p.lock<Delivery>(id, async () => {
      const { records } = p;
      function latest(kind: string) {
        let found: Readonly<Proof> | undefined;
        const ok = records.current(id, kind, max - 1, (proof) => {
          found = proof;
          return true;
        });
        check(ok || !found);
        return found;
      }
      const current = async () => {
        check(p.mode === 'controlled');
        const item = structuredClone(await p.current(id));
        check(
          item.id === id &&
            item.authorized === true &&
            item.sensitive === false &&
            item.actionable === true &&
            positive(item.version) &&
            hex(item.material),
        );
        check(['open', 'accepted', 'dismissed', 'deferred', 'superseded'].includes(item.status));
        if (!item.target) return null;
        check(item.granted === true);
        const { repository, repositoryId, ownerId, sender, audience } = item.target;
        check(
          [repositoryId, ownerId, sender].every(positive) &&
            hex(audience) &&
            /^[\w.-]+\/[\w.-]+$/.test(repository),
        );
        check(same(item.target, { repository, repositoryId, ownerId, sender, audience }));
        check(
          same(await p.destination(), {
            ...item.target,
            visibility: 'private',
            scope: 'issues:write',
            active: true,
          }),
        );
        check(same(await p.current(id), item) && p.mode === 'controlled');
        validate(id, item.fields, p);
        return item;
      };
      const item = await current();
      if (!item?.target) return { state: 'pending', reason: 'Approve a private destination.' };
      const { target, version, material, fields, status } = item;
      const { repositoryId, sender } = target;
      const destination = hash(
        target.repository,
        target.ownerId,
        repositoryId,
        target.audience,
        sender,
      );
      const stamp = hash('version', id, destination, version, status, material, fields);
      const watermark = latest('issue.version');
      if (watermark?.issued === version) check(watermark.reference === stamp);
      check(watermark || !records.effect(id, 'issue.after.0'));
      check(!watermark || (watermark.issuer === destination && watermark.issued <= version));
      if (!watermark || watermark.issued < version)
        records.record(id, 'issue.version', {
          issuer: destination,
          issued: version,
          expires: max,
          reference: stamp,
        });
      const intent = latest('issue.intent');
      const link = latest('issue.link');
      const slot = (v: number) => `issue.after.${v}`;
      const prior = link?.issued ?? 0;
      const effect = records.effect(id, slot(prior));
      uncertain = effect?.state === 'uncertain';
      check(!effect || uncertain);
      check(!link || (intent && intent.issued >= prior));
      check(uncertain ? intent && intent.issued > prior : (intent?.issued ?? 0) === prior);
      const identity = (issue: Issue) => `${issue.issueId}:${issue.number}`;
      const projection = (v: number, m: string, f: Fields) =>
        hash(
          'issue',
          id,
          destination,
          v,
          m,
          f.title,
          f.reference,
          f.impact,
          f.behavior,
          f.check,
          f.role,
        );
      const verifyHistory = (expected: Readonly<Proof> | undefined) => {
        const mark = latest('issue.version');
        check(
          mark?.issuer === destination &&
            mark.reference === stamp &&
            mark.issued === version &&
            same(latest('issue.intent'), expected) &&
            same(latest('issue.link'), link),
        );
      };
      const read = async (expected: Readonly<Proof> | undefined) => {
        check(same(await current(), item) && p.mode === 'controlled');
        verifyHistory(expected);
        const result = structuredClone(await p.readback(repositoryId, id));
        check(
          result.complete === true && Array.isArray(result.issues) && result.issues.length <= 1,
        );
        check(same(await current(), item));
        verifyHistory(expected);
        if (!result.issues.length) return null;
        const row = result.issues[0];
        check(
          row.open === true &&
            row.repositoryId === repositoryId &&
            row.sender === sender &&
            positive(row.number) &&
            positive(row.issueId),
        );
        check(!link || link.issuer === identity(row));
        validate(id, row.fields, p);
        return row;
      };
      function settle(row: Issue, proof: Readonly<Proof>) {
        check(proof.reference === projection(proof.issued, proof.issuer, row.fields));
        const receipt = hash('linked', proof.reference, identity(row));
        records.confirmRegistered(
          id,
          slot(prior),
          receipt,
          0,
          'issue.link',
          { issuer: identity(row), reference: receipt, issued: proof.issued, expires: max },
          (r) => r === receipt,
        );
        uncertain = false;
        return { state: 'linked' as const, reason: 'Verified private issue.', number: row.number };
      }
      if (status !== 'open' && !uncertain)
        return { state: 'pending', reason: 'Owner decision suppresses delivery.' };
      const row = await read(intent);
      if (uncertain) {
        check(row && intent);
        return settle(row, intent);
      }
      if (link) {
        check(
          row &&
            intent &&
            intent.reference === projection(prior, intent.issuer, row.fields) &&
            link.reference === hash('linked', intent.reference, identity(row)),
        );
        if (same(row.fields, fields) || intent.issuer === material || version <= prior)
          return { state: 'linked', reason: 'No eligible update.', number: row.number };
      } else check(!row);
      check(same(await current(), item));
      verifyHistory(intent);
      const proof = {
        issuer: material,
        reference: projection(version, material, fields),
        issued: version,
        expires: max,
      };
      // A crash between reservation and intent recording freezes the slot; it
      // never creates a new destination or authorizes a duplicate send.
      records.reserve(id, slot(prior), 0);
      uncertain = true;
      records.record(id, 'issue.intent', proof);
      verifyHistory(proof);
      check(p.mode === 'controlled');
      try {
        if (row) await p.update(repositoryId, row.number, structuredClone(fields));
        else await p.create(repositoryId, structuredClone(fields));
      } catch {
        /* The provider may have committed even on a transport error. */
      }
      const observed = await read(proof);
      check(observed);
      return settle(observed, proof);
    });
  } catch {
    return uncertain
      ? { state: 'uncertain', reason: 'Reconcile the reserved private write before retrying.' }
      : { state: 'blocked', reason: 'Verify private routing, access and issue history.' };
  }
}
