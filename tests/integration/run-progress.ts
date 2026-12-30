import type { Client } from 'pg';
import type { RunMessage } from '../../src/server/run-session.ts';
import { turnHistory, turnStore } from '../../src/server/run-store.ts';
import type { ViewResult } from '../../src/view/contracts.ts';

export type Progress = {
  status: 'progress';
  turn: string;
  generation: number;
  phase: string;
  active: boolean;
};
export type Reply =
  | ViewResult
  | Progress
  | { status: 'history'; entries: Progress[]; cursor: string | null }
  | { status: 'busy' };
export type RunReader = (
  input: RunMessage,
  release: (value: Reply) => void,
  signal: AbortSignal,
) => Promise<void>;
export function progress(turn: string, generation: number, phase: string): Progress {
  return { status: 'progress', turn, generation, phase, active: phase === 'active' };
}
export function delayed(input: RunMessage) {
  return (
    input.action === 'start' &&
    input.text === 'Check the controlled work order.' &&
    input.hint === undefined &&
    input.attachments === undefined
  );
}

// A paused synthetic order has no external effects. Only this known checkpoint
// may continue without a provider receipt. Other interruptions stay fenced.
export async function inspectOrder(
  client: Client,
  token: string,
  input: RunMessage,
): Promise<Reply> {
  const denied = { status: 'unavailable' } as const;
  const { chat } = input;
  if (input.action === 'history') {
    const page = await turnHistory(client, token, chat, input.cursor);
    if (!page) return denied;
    return {
      status: 'history',
      entries: page.entries.map((row) => progress(row.turn, row.generation, row.state)),
      cursor: page.cursor,
    };
  }
  const { turn } = input;
  const store = turnStore(client, token);
  const canonicalRequest = 'isolated delayed order v1';
  if (input.action === 'start') {
    if (!delayed(input)) return denied;
    const result = await store(chat, turn, { action: 'start', canonicalRequest });
    if (result.outcome === 'busy') return { status: 'busy' };
    if (!['started', 'replay'].includes(result.outcome)) return denied;
  }
  if (input.action === 'resume') {
    const known = await store(chat, turn, { action: 'identify', canonicalRequest });
    if (known.outcome !== 'replay' || known.generation !== input.expected) return denied;
  }
  if (input.action === 'cancel' || input.action === 'resume') {
    const result = await store(chat, turn, { action: input.action, expected: input.expected });
    if (result.outcome !== (input.action === 'cancel' ? 'cancelled' : 'resumed')) return denied;
  }
  const current = await store(chat, turn, { action: 'status' });
  if (!current.generation) return denied;
  return progress(turn, current.generation, current.outcome);
}
