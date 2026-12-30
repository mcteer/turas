import { createHash } from 'node:crypto';
import { validId } from './data-policy.ts';
import {
  type Audience,
  type Contribution,
  parseKnowledge,
  type ReceiptReply,
} from './knowledge-contract.ts';
import { authorizeKnowledge, type KnowledgeGrant } from './knowledge-policy.ts';

type Origin = 'original' | 'relayed' | 'research';
/** A research exemption is available only to the independently verified discovery path. */
export function eligibleOrigin(
  role: KnowledgeGrant['role'],
  origin: Origin,
  verified: boolean,
  audience: Audience,
) {
  if (audience === 'shared') return 'pending';
  return (role === 'Admin' && origin === 'original') || (origin === 'research' && verified)
    ? 'exempt'
    : 'pending';
}

type Entry = { receipt: string; audience: Audience; policy: number; access: number };
type IntakeTransaction = {
  lock: () => Promise<KnowledgeGrant | null>;
  apply: (
    command: Contribution & { digest: string; state: 'pending' | 'preparing' },
  ) => Promise<Entry | null>;
  receipt: (key: string) => Promise<Entry | null>;
};
export type IntakeStore = <T>(body: (tx: IntakeTransaction) => Promise<T>) => Promise<T>;
const denied = { status: 'blocked' } as const;

/** The trusted caller supplies a session-scoped store. Returning a receipt or
 * replaying a command requires the same current rights as the initial write. */
export function intake(saved: KnowledgeGrant, clock: () => number, store: IntakeStore) {
  return async (raw: unknown): Promise<ReceiptReply> => {
    const request = parseKnowledge(raw);
    if (!request || (request.action !== 'contribute' && request.action !== 'receipt'))
      return denied;
    try {
      return await store(async (tx) => {
        const current = await tx.lock();
        const now = clock();
        if (!current || !authorizeKnowledge(request, saved, current, now)) return denied;
        let row: Entry | null;
        if (request.action === 'receipt') row = await tx.receipt(request.key);
        else {
          const { subject, audience, text, category, observed, expected } = request;
          if (Date.parse(observed) > now) return denied;
          const digest = createHash('sha256')
            .update(
              JSON.stringify([
                current.workspace,
                current.principal,
                current.policy,
                current.access,
                subject,
                audience,
                text,
                category,
                observed,
                expected ?? null,
                request.support ?? null,
              ]),
            )
            .digest('hex');
          const state =
            eligibleOrigin(current.role, 'relayed', false, audience) === 'exempt'
              ? 'preparing'
              : 'pending';
          row = await tx.apply({ ...request, digest, state });
        }
        if (!row) return denied;
        if (
          !validId(row.receipt) ||
          row.policy !== current.policy ||
          row.access !== current.access ||
          !current.audiences.includes(row.audience) ||
          !current.permissions.includes('contribute') ||
          !saved.permissions.includes('contribute') ||
          (request.action === 'contribute' && request.audience !== row.audience) ||
          !authorizeKnowledge(request, saved, await tx.lock(), clock())
        )
          throw Error('stale knowledge transaction');
        return { status: 'partial', coverage: 'pending', receipt: row.receipt } as const;
      });
    } catch {
      return denied;
    }
  };
}

import type { Writer } from './data-command.ts';

/** Use only with a supervisor-bound service transaction. The database independently
 * validates the requested subject and derives both origin and receipt fingerprint. */
export function postgresIntake(
  write: Writer,
  capability: string,
  saved: KnowledgeGrant,
): IntakeStore {
  return (body) =>
    write(async (client) => {
      const lock = async (): Promise<KnowledgeGrant | null> => {
        const result = await client.query('SELECT * FROM knowledge.authority($1,$2)', [
          capability,
          saved.subject,
        ]);
        if (result.rowCount !== 1) return null;
        const row = result.rows[0];
        return {
          ...saved,
          workspace: row.workspace,
          actor: row.actor,
          principal: row.principal,
          role: row.kind,
          policy: row.policy,
          access: row.access_version,
          expires: Math.min(saved.expires, row.expires.getTime()),
        };
      };
      const submit = async (key: string, command?: Contribution): Promise<Entry | null> => {
        const result = await client.query<Entry>(
          'SELECT * FROM knowledge.submit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
          [
            capability,
            saved.subject,
            key,
            command?.audience ?? null,
            command?.category ?? null,
            command?.text ?? null,
            command?.observed ?? null,
            command?.expected ?? null,
            !command,
            command?.support ?? null,
          ],
        );
        return result.rows[0] ?? null;
      };
      return body({
        lock,
        apply: (command) => submit(command.key, command),
        receipt: (key) => submit(key),
      });
    });
}
