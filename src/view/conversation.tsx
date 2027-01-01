'use client';
import { useEffect, useRef, useState } from 'react';
import type {
  CoverageInput,
  EntryInput,
  OutcomeInput,
  ReportInput,
  ViewAdapter,
  ViewResult,
} from './contracts';
import { type Answer, research, useResearchLease } from './public-reports';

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

type Review = {
  selection: string;
  change:
    | { action: 'transfer'; transfer: { key: string; expected: string } }
    | { action: 'outcome'; outcome: OutcomeInput }
    | { action: 'coverage'; coverage: CoverageInput }
    | { action: 'saveEntry'; entry: EntryInput }
    | { action: 'report'; report: ReportInput };
  token: string;
  chat: string;
  expires: number;
};

// Only explicit, fully named requests enter the review flow. A page hint
// or a model response can never provide a missing target.
async function draftEntry(adapter: ViewAdapter, text: string, chat: string, signal: AbortSignal) {
  const match =
    /^(add a note to|log (\d{1,4}) minutes on|review outcome for|transfer responsibility for|change coverage for|submit report for|approve report for|return report for) ([^/:]+) \/ ([^/:]+): ([\s\S]+)$/i.exec(
      text,
    );
  if (!match) return null;
  const [, verb, minutes, customer, title, body] = match;
  if (verb.toLowerCase() === 'review outcome for') {
    // The operator identifies an observation. Only the server can determine
    // the measured result, current owner and applicable baseline.
    const parts = body.split('|').map((field) => field.trim());
    if (![2, 4].includes(parts.length) || parts.some((value) => !value)) return null;
    const [due, evidence, day, action] = parts;
    // Completed engagements leave the active list, but their assigned
    // reviewer can still resolve an exact due date through the service.
    const target = await adapter(
      { version: 1, action: 'reviewTarget', customer: customer.trim(), title: title.trim(), due },
      signal,
    );
    if (!('reviewTarget' in target)) return null;
    const selection = target.reviewTarget;
    const change = {
      action: 'outcome' as const,
      outcome: { key: crypto.randomUUID(), due, evidence, followUp: day ? { day, action } : null },
    };
    const response = await adapter(
      { version: 1, selection, ...change, review: { chat, action: 'prepare' } },
      signal,
    );
    if (!('preview' in response)) return null;
    const { token, summary, expires } = response.preview;
    return { summary, review: { selection, change, chat, token, expires } };
  }
  const list = await adapter({ version: 1, action: 'engagements' }, signal);
  if (!('engagements' in list)) return null;
  const same = (left: string, right: string) =>
    left.trim().toLowerCase() === right.trim().toLowerCase();
  const matches = list.engagements.filter(
    (row) => same(row.customer, customer) && same(row.title, title),
  );
  if (matches.length !== 1) return null;
  const { selection } = matches[0];
  const result = await adapter({ version: 1, action: 'engagement', selection }, signal);
  if (!('engagement' in result)) return null;
  const item = result.engagement;
  if (item.selection !== selection || !same(item.customer, customer) || !same(item.title, title))
    return null;
  const base = { key: crypto.randomUUID(), expected: item.head };
  if (verb.toLowerCase() === 'transfer responsibility for') {
    // The operator identifies the engagement. The service alone resolves
    // the accepted proof, recipient, contact and dates under current access.
    if (!same(body, 'accepted handoff')) return null;
    const change = { action: 'transfer' as const, transfer: base };
    const response = await adapter(
      { version: 1, selection, ...change, review: { chat, action: 'prepare' } },
      signal,
    );
    if (!('preview' in response)) return null;
    const { token, summary, expires } = response.preview;
    return { summary, review: { selection, change, chat, token, expires } };
  }
  if (verb.toLowerCase() === 'change coverage for') {
    const parts = body.split('|').map((field) => field.trim());
    if (parts.length !== 3 || parts.some((v) => !v)) return null;
    const [contact, day, commitment] = parts;
    const change = { action: 'coverage' as const, coverage: { ...base, contact, day, commitment } };
    const response = await adapter(
      { version: 1, selection, ...change, review: { chat, action: 'prepare' } },
      signal,
    );
    if (!('preview' in response)) return null;
    const { token, summary, expires } = response.preview;
    return { summary, review: { selection, change, chat, token, expires } };
  }
  if (verb.toLowerCase().endsWith('report for')) {
    const reporting = item.reporting;
    if (!reporting) return null;
    const common = {
      ...base,
      baseline: reporting.baseline,
      day: item.today,
      evidence: [reporting.evidence],
    };
    let report: ReportInput;
    if (/^submit/i.test(verb)) {
      if (reporting.action !== 'submit' || !item.objectives) return null;
      const fields = body.split('|').map((v) => v.trim());
      const [health, recovery, summary, blocker, next] = fields;
      if (
        fields.length !== 5 ||
        !(
          recovery === 'open' ||
          recovery === 'verified' ||
          recovery === 'workaround' ||
          recovery === 'exception'
        ) ||
        !(health === 'Blocked' || health === 'At Risk' || health === 'On Track')
      )
        return null;
      report = {
        ...common,
        action: 'submit',
        health,
        recovery,
        summary,
        blocker,
        next,
        complete: item.objectives.filter((o) => o.complete).map((o) => o.id),
      };
    } else {
      if (reporting.action !== 'review' || !reporting.pending) return null;
      report = {
        ...common,
        action: 'review',
        revision: reporting.pending.revision,
        decision: /^approve/i.test(verb) ? 'approve' : 'return',
        reason: body,
      };
    }
    const change = { action: 'report' as const, report };
    const result = await adapter(
      { version: 1, selection, ...change, review: { chat, action: 'prepare' } },
      signal,
    );
    if (!('preview' in result)) return null;
    const { token, summary, expires } = result.preview;
    return { summary, review: { selection, change, chat, token, expires } };
  }
  const entry: EntryInput = minutes
    ? {
        ...base,
        action: 'activity',
        day: item.today,
        hours: Math.floor(Number(minutes) / 60),
        minutes: Number(minutes) % 60,
        work: body,
        diagnosis: '',
        solution: '',
        result: '',
      }
    : { ...base, action: 'note', text: body };
  const response = await adapter(
    { version: 1, action: 'saveEntry', selection, entry, review: { action: 'prepare', chat } },
    signal,
  );
  if (!('preview' in response)) return null;
  const { token, summary, expires } = response.preview;
  return {
    summary,
    review: { selection, change: { action: 'saveEntry' as const, entry }, chat, token, expires },
  };
}

export function useConversation(adapter?: ViewAdapter, publicResearch = false) {
  const [messages, show] = useState<(Answer & { id: number; question: string })[]>([]);
  useResearchLease(messages.find((m) => m.revision)?.revision, () =>
    show((items) => items.filter((item) => !item.revision)),
  );
  // The list holds only session-local routing data. A reopened brief must be read again.
  const [threads, list] = useState<{ id: string; title: string; archived: boolean }[]>([]);
  const [selected, select] = useState<string>();
  const [busy, waiting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const [review, offer] = useState<Review | null>(null);
  useEffect(() => {
    if (!review) return;
    const timeout = window.setTimeout(
      () => {
        offer(null);
        show([]);
      },
      Math.max(0, review.expires - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [review]);
  const chat = useRef('');
  const sequence = useRef(0);
  useEffect(() => {
    const clear = () => {
      pending.current?.abort();
      pending.current = null;
      offer(null);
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
    offer(null);
    chat.current = '';
    if (adapter && location.hash.startsWith('#chat-'))
      history.replaceState(history.state, '', location.pathname + location.search);
  }
  async function answerReview(action: 'confirm' | 'cancel') {
    if (!adapter || !review || pending.current || review.chat !== chat.current) return;
    const { chat: key, token, selection, change } = review;
    const controller = new AbortController();
    pending.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]);
    waiting(true);
    offer(null);
    show([]);
    let answer = 'Unable to confirm the change. Check the engagement before trying again.';
    try {
      const result = await adapter(
        { version: 1, ...change, selection, review: { chat: key, action, token } },
        signal,
      );
      if ('general' in result && (action === 'cancel' || change.action !== 'saveEntry'))
        answer = result.general;
      if (
        change.action === 'saveEntry' &&
        'engagement' in result &&
        result.receipt === change.entry.key &&
        action === 'confirm'
      )
        answer = change.entry.action === 'note' ? 'Note saved.' : 'Activity saved.';
      if (result.status === 'conflict')
        answer = 'This engagement changed. Reopen it before trying again.';
    } catch {
      // A dropped reply does not establish whether the write took effect.
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        waiting(false);
        show([{ id: ++sequence.current, question: '', answer }]);
      }
    }
  }
  async function ask(question: string) {
    if (pending.current) return;
    const id = ++sequence.current;
    const general =
      'A rollback restores a previous working version after a change causes a problem.';
    if (!adapter) {
      if (publicResearch && !/^what is (a )?rollback\??$/i.test(question)) {
        const controller = new AbortController();
        pending.current = controller;
        waiting(true);
        try {
          const result = await research(
            question,
            AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]),
            messages.at(-1)?.question,
          ).catch(() => ({
            answer: 'Research could not finish. Check your connection and try again.',
          }));
          if (pending.current === controller)
            show((items) => [
              ...items.filter((item) => !item.revision).slice(-19),
              { id, question, ...result },
            ]);
        } finally {
          if (pending.current === controller) {
            pending.current = null;
            waiting(false);
          }
        }
        return;
      }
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
    offer(null);
    // No prior protected answer remains on screen while the next authority is checked.
    show([]);
    waiting(true);
    const current = new AbortController();
    pending.current = current;
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(9000)]);
    try {
      if (
        /^(add a note to|log \d+ minutes on|review outcome for|transfer responsibility for|change coverage for|(?:submit|approve|return) report for) /i.test(
          question,
        )
      ) {
        const draft = await draftEntry(adapter, question, chat.current, signal);
        if (signal.aborted) return;
        offer(draft?.review ?? null);
        show([
          {
            id,
            question: '',
            answer:
              draft?.summary ?? 'No change prepared. Check the customer, engagement and entry.',
          },
        ]);
        return;
      }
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
  return { ask, reset, review, answerReview, messages, busy, threads, selected, reopen, archive };
}
