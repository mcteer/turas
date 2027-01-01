'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RunMessage } from '../../src/server/run-session';
import type { ViewAdapter, ViewRequest } from '../../src/view/contracts';
import type { Progress, Reply } from '../integration/run-progress';

async function request(body: RunMessage | ViewRequest, signal: AbortSignal): Promise<Reply> {
  const response = await fetch('/view', {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]),
  });
  if (!response.ok) throw Error('View unavailable');
  return response.json();
}

type Watch = { chat: string; turn: string; since: number; current: Progress };
function watch(chat: string, value: Progress, since: number): Watch | null {
  if (
    location.hash !== `#chat-${chat}` ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 1 ||
    !/^[a-f0-9-]{36}$/.test(value.turn)
  )
    return null;
  if (
    (value.phase === 'active' && value.active === true) ||
    (value.phase === 'interrupted' && value.active === false)
  )
    return { chat, turn: value.turn, since, current: value };
  return null;
}

export function useProgress() {
  const [pending, set] = useState<Watch | null>(null);
  const [slow, announce] = useState(false);
  const epoch = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const chat = location.hash.match(/^#chat-([a-f0-9-]{36})$/)?.[1];
    const id = ++epoch.current;
    if (chat)
      void request({ version: 2, action: 'history', chat }, controller.signal)
        .then((result) => {
          if (id !== epoch.current || result.status !== 'history') return;
          const [latest] = result.entries;
          if (latest) set(watch(chat, latest, Date.now()));
        })
        .catch(() => {});
    function detach() {
      epoch.current++;
      set(null);
      announce(false);
    }
    window.addEventListener('pagehide', detach);
    window.addEventListener('hashchange', detach);
    return () => {
      epoch.current++;
      controller.abort();
      window.removeEventListener('pagehide', detach);
      window.removeEventListener('hashchange', detach);
    };
  }, []);
  const read = useCallback<ViewAdapter>(async (input, signal) => {
    if (input.action !== 'turn') {
      const result = await request(input, signal);
      if (result.status === 'history' || result.status === 'progress' || result.status === 'busy')
        return { status: 'unavailable' };
      return result;
    }
    const { chat, turn } = input;
    const since = Date.now();
    const id = ++epoch.current;
    let value: Reply;
    try {
      value = await request({ ...input, version: 2, action: 'start' }, signal);
    } catch {
      if (signal.aborted || location.hash !== `#chat-${chat}`) return { status: 'unavailable' };
      value = await request({ version: 2, action: 'status', chat, turn }, signal);
    }
    if (id !== epoch.current || signal.aborted) return { status: 'unavailable' };
    if (value.status === 'busy')
      return { status: 'complete', general: 'A request is already in progress.' };
    if (value.status === 'history') return { status: 'unavailable' };
    if (value.status !== 'progress') return value;
    const next = value.turn === turn ? watch(chat, value, since) : null;
    if (!next) return { status: 'unavailable' };
    set(next);
    announce(false);
    return { status: 'complete', general: 'Request received.' };
  }, []);
  useEffect(() => {
    if (!pending) return;
    const { chat, turn, since } = pending;
    const controller = new AbortController();
    let wait = 500;
    let timer: number;
    const valid = () =>
      !controller.signal.aborted && location.hash === `#chat-${chat}` && Date.now() - since < 20000;
    async function check() {
      if (!valid()) {
        if (!controller.signal.aborted) set(null);
        return;
      }
      try {
        const result = await request(
          { version: 2, action: 'status', chat, turn },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (result.status !== 'progress' || result.turn !== turn || !watch(chat, result, since)) {
          set(null);
          return;
        }
        if (
          result.generation !== pending?.current.generation ||
          result.phase !== pending.current.phase
        ) {
          set(watch(chat, result, since));
          return;
        }
      } catch {
        if (controller.signal.aborted) return;
      }
      wait = Math.min(wait * 2, 2000);
      timer = window.setTimeout(check, wait);
    }
    timer = window.setTimeout(check, wait);
    const slow = window.setTimeout(
      () => {
        if (valid()) announce(true);
      },
      Math.max(0, 10000 - (Date.now() - since)),
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(slow);
    };
  }, [pending]);
  async function act(action: 'resume' | 'cancel') {
    if (!pending || location.hash !== `#chat-${pending.chat}`) return;
    const { chat, turn, current, since } = pending;
    try {
      const result = await request(
        { version: 2, chat, turn, action, expected: current.generation },
        AbortSignal.timeout(9000),
      );
      const next =
        result.status === 'progress' && result.turn === turn ? watch(chat, result, since) : null;
      set((previous) => (previous === pending ? next : previous));
    } catch {
      /* Status polling reconciles lost acknowledgements. */
    }
  }
  // Only this isolated adapter supports assessment reads. Server scope still controls each tile.
  const directoryReader = useMemo(
    () =>
      Object.assign((...args: Parameters<ViewAdapter>) => read(...args), {
        assessedDirectory: true as const,
        profilePeriod: { from: '2026-01-01T00:00:00Z', to: '2026-04-01T00:00:00Z' },
      }),
    [read],
  );
  return {
    read: directoryReader,
    controls: pending && (
      <aside aria-label="Turn progress">
        <output>
          {pending.current.active ? (slow ? 'Still working' : 'Working') : 'Interrupted'}
        </output>
        {!pending.current.active && (
          <button type="button" onClick={() => void act('resume')}>
            Resume turn
          </button>
        )}
        <button type="button" onClick={() => void act('cancel')}>
          Cancel turn
        </button>
      </aside>
    ),
  };
}
