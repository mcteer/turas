'use client';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import type {
  CoverageInput,
  EntryInput,
  OutcomeInput,
  ReportInput,
  ViewAdapter,
  ViewResult,
} from './contracts';
import { workloadBrief } from './contracts';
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
    return workloadBrief(result.profile);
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

type StoredMessage = Answer & { id: number; question: string };
type StoredChat = {
  threads: { id: string; title: string; archived: boolean }[];
  messages?: StoredMessage[];
  revision: string;
  pendingCount?: number;
  guidance?: {
    id: string;
    series: string | null;
    product: string;
    excerpt: string | null;
    timecode: string | null;
    source: string | null;
    recommendation: string;
  }[];
  queue?: {
    id: string | null;
    organization: string;
    source: string;
    product: string | null;
    finding: string | null;
    published: string | null;
    review_by: string;
  }[];
};

export function historyRequest(command: object, signal: AbortSignal, binding: string) {
  return boundRequest<StoredChat>(command, signal, binding);
}
export async function boundRequest<T>(
  command: object,
  signal: AbortSignal,
  binding: string,
): Promise<T> {
  const response = await fetch('/public-research', {
    method: 'POST',
    headers: {
      'x-turas-research': 'history',
      'x-turas-binding': binding,
      'Content-Type': 'application/json',
    },
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(72000)]),
    redirect: 'error',
    body: JSON.stringify(command),
  });
  if (!response.ok)
    throw Error(
      response.status === 401
        ? 'Sign in again.'
        : response.status === 409
          ? 'The information changed. Reopen this conversation.'
          : response.status === 429
            ? 'Please try again in a minute.'
            : 'History unavailable. Refresh to check what was saved.',
    );
  return response.json();
}
// Only a navigation hint. Never persist chat content or credentials in the tab.
const threadKey = 'turas.currentThread';
function rememberThread(id?: string) {
  try {
    if (id) sessionStorage.setItem(threadKey, id);
    else sessionStorage.removeItem(threadKey);
  } catch {
    // The authenticated list still supports manual reopening without storage.
  }
}

function previousThread() {
  try {
    return sessionStorage.getItem(threadKey);
  } catch {
    return null;
  }
}

export function useConversation(adapter?: ViewAdapter, publicResearch = false, binding?: string) {
  const saved = !!binding;
  const [messages, show] = useState<StoredMessage[]>([]);
  const [profileRefresh, refreshProfiles] = useState(0);
  const [listRevision, mark] = useState<string>();
  const [notice, notify] = useState('');
  const [threads, list] = useState<{ id: string; title: string; archived: boolean }[]>([]);
  const [selected, select] = useState<string>();
  const [busy, waiting] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const [review, offer] = useState<Review | null>(null);

  async function sync(command: {
    action: string;
    id?: string;
    before?: number;
    [k: string]: unknown;
  }) {
    if (!binding) return;
    // Never carry a confirmation into a different or archived conversation.
    if (review) show([]);
    offer(null);
    chat.current = '';
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    waiting(true);
    notify('');
    try {
      const state = await historyRequest(command, request.signal, binding);
      if (request.signal.aborted || document.hidden) return;
      if (command.action === 'list') {
        const last = previousThread();
        // Reauthorize against this session before asking for any messages.
        if (last && state.threads.some((t) => t.id === last && !t.archived)) {
          await sync({ action: 'open', id: last });
          return;
        }
        rememberThread();
      }
      list(state.threads);
      mark(state.revision);
      if (state.messages && command.id) {
        const page = state.messages;
        if (command.action === 'ask' && page.at(-1)?.reports) refreshProfiles((n) => n + 1);
        show((items) =>
          command.before && items[0]?.revision === state.revision ? [...page, ...items] : page,
        );
        rememberThread(state.threads.find((t) => t.id === command.id && !t.archived)?.id);
        select(command.id);
      } else if (
        (command.action === 'erase' || command.action === 'archive') &&
        command.id === selected
      ) {
        rememberThread();
        select(undefined);
        show([]);
      } else if (command.action === 'propose' || command.action === 'suggestGuidance')
        notify('Submitted for review.');
    } catch (error) {
      if (!request.signal.aborted) {
        show([]);
        list([]);
        mark(undefined);
        rememberThread();
        select(undefined);
        notify(error instanceof Error ? error.message : 'History unavailable.');
      }
    } finally {
      if (pending.current === request) {
        pending.current = null;
        waiting(false);
      }
    }
  }
  useResearchLease(
    messages.find((m) => m.revision)?.revision ?? listRevision,
    () => {
      show((items) => items.filter((item) => !item.revision));
      if (saved) {
        list([]);
        mark(undefined);
        if (!document.hidden)
          void sync(selected ? { action: 'open', id: selected } : { action: 'list' });
      }
    },
    binding,
  );
  const reloadHistory = useEffectEvent(() => {
    if (document.hidden) {
      offer(null);
      pending.current?.abort();
      pending.current = null;
      waiting(false);
      show([]);
      list([]);
      return;
    }
    void sync(selected ? { action: 'open', id: selected } : { action: 'list' });
  });
  useEffect(() => {
    if (!saved) return;
    function refresh() {
      reloadHistory();
    }
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [saved]);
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
    if (saved) rememberThread();
    notify('');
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
    const change =
      /^(add a note to|log \d+ minutes on|review outcome for|transfer responsibility for|change coverage for|(?:submit|approve|return) report for) /i.test(
        question,
      );
    if (saved && !(adapter && change)) {
      offer(null);
      await sync({
        action: 'ask',
        question,
        id: selected ?? crypto.randomUUID(),
        create: !selected,
        turn: crypto.randomUUID(),
      });
      return;
    }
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
          if (pending.current === controller && 'reports' in result && result.reports)
            refreshProfiles((n) => n + 1);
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
    if (saved) chat.current = selected ?? crypto.randomUUID();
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
      if (change) {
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
    offer(null);
    if (!threads.some((t) => t.id === id)) return;
    if (saved) {
      show([]);
      void sync({ action: 'open', id });
      return;
    }
    reset();
    history.replaceState(history.state, '', '#chat-' + id);
    void ask('What proof is still missing?');
  }
  function archive(id: string, archived: boolean) {
    if (saved) {
      void sync({ action: 'archive', id, archived });
      return;
    }
    list((rows) => rows.map((row) => (row.id === id ? { ...row, archived } : row)));
    if (id === selected) reset();
  }
  return {
    sync,
    profileRefresh,
    notice,
    ask,
    reset,
    review,
    answerReview,
    messages,
    busy,
    threads,
    selected,
    reopen,
    archive,
  };
}
