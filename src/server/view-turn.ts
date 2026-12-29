import { createHash } from 'node:crypto';
import type { ViewRequest, ViewResult } from '../view/contracts.ts';

type Turn = Extract<ViewRequest, { action: 'turn' }>;
type Send = (result: ViewResult) => void;
type Read = (selection: string, release: Send) => Promise<void>;
export const scriptVersion = 1;

// Session-owned intent state only. Replaying a question always goes through a fresh read.
export function scriptedTurns(resolve: (label: string) => string | undefined) {
  const subjects = new Map<string, { turn: string; selection?: string }>();
  const pending = new Set<string>();
  const seen = new Map<string, { intent: string; selection?: string }>();
  return async function dispatch(input: Turn, read: Read, send: Send, signal: AbortSignal) {
    // The wire contract accepts both cases for UUIDs. Use one identity throughout.
    const chat = input.chat.toLowerCase();
    const turn = input.turn.toLowerCase();
    const hint = input.hint?.toLowerCase();
    const { text } = input;
    if (signal.aborted) return;
    if (pending.has(chat)) return send({ status: 'blocked' });
    const intent = createHash('sha256')
      .update(JSON.stringify([chat, text, hint]))
      .digest('hex');
    const old = seen.get(turn);
    if ((old && old.intent !== intent) || (!old && seen.size >= 100))
      return send({ status: 'blocked' });
    const general = /^what is (?:a )?rollback\??$/i.test(text);
    const follow = /^what proof is still missing\??$/i.test(text);
    const explicit =
      /^(?:what changed for alder procurement, who runs it and what proof is missing|what about alder procurement)\??$/i.test(
        text,
      )
        ? 'Alder Procurement'
        : /^what about alder engineering\??$/i.test(text)
          ? 'Alder Engineering'
          : undefined;
    const current = subjects.get(chat);
    const selection = old
      ? old.selection
      : explicit
        ? resolve(explicit)
        : follow
          ? current
            ? current.selection
            : hint
          : undefined;
    seen.set(turn, { intent, selection });
    // Page hints may initialize a chat, never revive cleared context.
    // A prior turn may be read again, but only the latest can update follow-ups.
    const advances = !old || current?.turn === turn;
    if (advances) subjects.set(chat, { turn });
    if (general)
      return send({
        status: 'complete',
        general: 'A rollback restores a previous working version after a change causes a problem.',
      });
    if (!selection) {
      if (follow || /^what about alder\??$/i.test(text)) return send({ status: 'needs_detail' });
      if (explicit || /^compare alder with birch\??$/i.test(text))
        return send({ status: 'unavailable' });
      return send({ status: 'blocked' });
    }
    pending.add(chat);
    let released = false;
    const release: Send = (result) => {
      if (signal.aborted || released) return;
      released = true;
      if (advances && (('profile' in result && result.profile) || 'delivery' in result))
        subjects.set(chat, { turn, selection });
      send(result);
    };
    try {
      await read(selection, release);
    } finally {
      pending.delete(chat);
      if (!released && !signal.aborted) release({ status: 'unavailable' });
    }
  };
}
