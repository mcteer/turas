import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { boundPosture, withPosture } from '../../src/server/run-binding.ts';
import type { Meter } from '../../src/server/run-inference.ts';
import { checkedResult } from '../../src/server/run-result.ts';
import {
  deliverySkill,
  generalAnswer,
  question,
  type RunMessage,
} from '../../src/server/run-session.ts';
import { admitTurn, chargeTurn, turnStore } from '../../src/server/run-store.ts';
import { usablePosture } from '../../src/server/view-contract.ts';
import type { Access, directory } from '../../src/server/view-directory.ts';
import type { ViewResult } from '../../src/view/contracts.ts';
import { askSkill } from './run-channel.ts';
import { inspectOrder } from './run-progress.ts';

type Release = (answer: ViewResult) => void;
type Read = (selection: string, release: Release) => Promise<void>;
type Connection = <T>(work: (client: Client) => Promise<T>) => Promise<T>;
type Start = Extract<RunMessage, { action: 'start' }>;

// Called only by the independently admitted VIEW rehearsal. No approved
// attachment inventory has been bound to this synthetic reader.
export function runtimeReader(
  connect: Connection,
  token: string,
  access: Access,
  list: ReturnType<typeof directory>,
  posture: Read,
) {
  async function start(input: Start, release: Release, signal: AbortSignal) {
    const intent = question(input.text);
    if (!intent || signal.aborted) return release({ status: 'unavailable' });
    // One TLS connection per synthetic actor. Admission commits before inference.
    // Each metering and settlement call still authorizes its own operation.
    return connect(async (client) => {
      const admission = await admitTurn(client, token, input, list, access, () => null);
      if (!('selection' in admission) || admission.outcome !== 'started')
        return release({
          status: admission.outcome === 'needs_input' ? 'needs_detail' : 'unavailable',
        });
      const selection = admission.selection;
      const session = randomUUID();
      const settle = (action: 'finish' | 'fail') =>
        turnStore(client, token)(input.chat, input.turn, { action, expected: 1 });
      const meter: Meter = (event, step) => {
        const charge = chargeTurn(client, token, input.chat, input.turn, 1, `model-${step}`);
        return event === 'reserve'
          ? charge.reserve([1])
          : charge.settle(1, event === 'unknown' ? 'unknown' : 0);
      };
      let finished = false;
      try {
        if (intent.kind === 'general') {
          const result = await askSkill(
            3002,
            intent.phrase,
            signal,
            async () => 'unavailable',
            meter,
          );
          const general = generalAnswer(intent.phrase);
          if (!general || !result.general || signal.aborted) return;
          finished = (await settle('finish')).outcome === 'finished';
          if (finished && !signal.aborted) release({ status: 'complete', general });
          return;
        }
        if (typeof selection !== 'string') return;
        const read = (send: Release) => posture(selection, send);
        let allowed = false;
        await read((answer) => {
          allowed = usablePosture(answer);
        });
        if (!allowed || signal.aborted) return;
        let verified: ViewResult | undefined;
        const ok = await withPosture(
          session,
          signal,
          read,
          async () => {
            // Delivery answers already come from the scoped, reviewed report.
            // Verify that same read without sending a question to a model.
            if (deliverySkill(intent.phrase)) return (await boundPosture(session)) === 'verified';
            const result = await askSkill(
              3002,
              intent.phrase,
              signal,
              () => boundPosture(session),
              meter,
            );
            return result.verified;
          },
          (answer) => {
            verified = answer;
          },
        );
        if (!ok || signal.aborted || !verified) return;
        finished = (await settle('finish')).outcome === 'finished';
        if (!finished || signal.aborted) return;
        // Terminal CAS precedes delivery. Re-open the service lock after that
        // await, so even a revocation during settlement suppresses the response.
        await read((answer) => {
          const current = () =>
            !signal.aborted && usablePosture(answer) && isDeepStrictEqual(answer, verified);
          if (!current()) return;
          const reference =
            'profile' in answer && answer.profile
              ? {
                  revision: answer.profile.revision,
                  observed: answer.profile.decidedAt.slice(0, 10),
                }
              : 'brief' in answer
                ? { revision: answer.brief.revision, observed: answer.brief.observed }
                : null;
          if (reference) {
            const today = new Date().toISOString().slice(0, 10);
            const source = {
              id: selection,
              ...reference,
              checked: today,
            };
            const result = checkedResult(
              {
                version: 1,
                owner: 'Turi',
                outcome: 'complete',
                evidence: [source],
                coverage: 'full',
                uncertainty: 'none',
                gaps: [],
                actions: [],
                receipts: [],
                reasons: [],
              },
              { today, sources: [source], receipts: [], required: [selection] },
              current,
            );
            if (result?.outcome !== 'complete') return;
          }
          release(answer);
        });
      } finally {
        if (!finished) await settle('fail');
      }
    });
  }
  // The host chooses the capability. Keep the conversation lock and the
  // delivery transaction on the same connection until the effect commits.
  async function bindEntry(
    client: Client,
    chat: string,
    key: string,
    digest: string,
    mode: 'prepare' | 'confirm' | 'replay',
  ) {
    const ask = turnStore(client, token);
    const canonicalRequest = 'delivery-entry-v1:' + digest;
    const known = await ask(chat, key, { action: 'identify', canonicalRequest });
    if (mode === 'replay')
      return (
        known.outcome === 'replay' &&
        known.generation === 1 &&
        (await ask(chat, key, { action: 'status' })).outcome === 'finished'
      );
    if (known.outcome !== 'vacant') return false;
    if (mode === 'prepare') return true;
    const began = await ask(chat, key, { action: 'start', canonicalRequest });
    if (began.outcome !== 'started') return false;
    if ((await ask(chat, key, { action: 'finish', expected: 1 })).outcome !== 'finished')
      throw Error('review unavailable');
    return true;
  }
  return Object.assign(start, {
    bindEntry,
    inspect: (input: RunMessage) => connect((client) => inspectOrder(client, token, input)),
  });
}
