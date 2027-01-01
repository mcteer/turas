'use client';
import { useEffect, useRef, useState } from 'react';
import type { ViewAdapter, ViewResult } from './contracts';

function describe(result: ViewResult) {
  if ('brief' in result) return result.brief.answer;
  if ('general' in result) return result.general;
  if ('delivery' in result)
    return (
      result.delivery
        .map((d) => [d.status, d.observedAt.slice(0, 10), d.proofNeeded].join(' · '))
        .join('\n') || 'Evidence incomplete.'
    );
  if ('profile' in result && result.profile) {
    const p = result.profile;
    return [
      p.label + ' · ' + p.decidedAt.slice(0, 10),
      'Operator · ' + (p.operators.join(', ') || 'Unknown'),
      ...p.measures.map(
        (m) => `${m.definition} · ${m.baseline} → ${m.observed} ${m.unit} · ${m.population}`,
      ),
      ...p.milestones
        .filter((m) => m.next && m.code.startsWith('S2.'))
        .map((m) => `${m.code} · ${m.next}`),
    ].join('\n');
  }
  if (result.status === 'needs_detail') return 'Which customer and workload do you mean?';
  if (result.status === 'blocked')
    return 'I can explain technical terms and summarize approved workload evidence.';
  return 'Current evidence is unavailable.';
}

export function useConversation(adapter?: ViewAdapter) {
  const [messages, show] = useState<{ id: number; question: string; answer: string }[]>([]);
  // The list holds only session-local routing data. A reopened brief must be read again.
  const [threads, list] = useState<{ id: string; title: string; archived: boolean }[]>([]);
  const [selected, select] = useState<string>();
  const [busy, waiting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const chat = useRef('');
  const sequence = useRef(0);
  useEffect(() => {
    const clear = () => {
      pending.current?.abort();
      pending.current = null;
      list([]);
      select(undefined);
      show([]);
      waiting(false);
    };
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      pending.current?.abort();
    };
  }, []);
  function reset() {
    pending.current?.abort();
    pending.current = null;
    waiting(false);
    show([]);
    select(undefined);
    chat.current = '';
    if (adapter && location.hash.startsWith('#chat-'))
      history.replaceState(history.state, '', location.pathname + location.search);
  }
  async function ask(question: string) {
    if (pending.current) return;
    const id = ++sequence.current;
    const general =
      'A rollback restores a previous working version after a change causes a problem.';
    if (!adapter) {
      const answer = /^what is (a )?rollback\??$/i.test(question)
        ? general
        : 'General technical help is available here. Try asking “What is a rollback?”';
      show((items) => [...items.slice(-19), { id, question, answer }]);
      return;
    }
    if (!chat.current) {
      chat.current = /^#chat-[a-f0-9-]{36}$/.test(location.hash)
        ? location.hash.slice(6)
        : crypto.randomUUID();
      history.replaceState(history.state, '', '#chat-' + chat.current);
    }
    // No prior protected answer remains on screen while the next authority is checked.
    show([]);
    waiting(true);
    const current = new AbortController();
    pending.current = current;
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(9000)]);
    try {
      const hint = new URLSearchParams(location.search).get('selection');
      const result = await adapter(
        {
          version: 1,
          action: 'turn',
          chat: chat.current,
          turn: crypto.randomUUID(),
          text: question,
          ...(hint ? { hint } : {}),
        },
        signal,
      );
      if (signal.aborted) return;
      const key = chat.current;
      if ('delivery' in result || ('profile' in result && result.profile)) {
        select(key);
        list((rows) =>
          [
            { id: key, title: 'Workload brief', archived: false },
            ...rows.filter((row) => row.id !== key),
          ].slice(0, 20),
        );
      } else {
        select(undefined);
        list((rows) =>
          result.status === 'unavailable' ? [] : rows.filter((row) => row.id !== key),
        );
      }
      show([
        { id, question: result.status === 'unavailable' ? '' : question, answer: describe(result) },
      ]);
    } catch {
      if (!current.signal.aborted)
        show([{ id, question: '', answer: 'Current evidence is unavailable.' }]);
    } finally {
      if (pending.current === current) {
        pending.current = null;
        waiting(false);
      }
    }
  }
  function reopen(id: string) {
    if (!threads.some((t) => t.id === id)) return;
    reset();
    history.replaceState(history.state, '', '#chat-' + id);
    void ask('What proof is still missing?');
  }
  function archive(id: string, archived: boolean) {
    list((rows) => rows.map((row) => (row.id === id ? { ...row, archived } : row)));
    if (id === selected) reset();
  }
  return { ask, reset, messages, busy, threads, selected, reopen, archive };
}
