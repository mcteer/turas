'use client';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Appearance } from './appearance';
import type { ViewAdapter, ViewResult } from './contracts';
import { boundRequest, historyRequest, useConversation } from './conversation';
import { Engagements } from './engagements';
import { ManageChat, ReviewSources } from './manage-chat';
import { Profiles } from './profile';
import { publicAddress } from './public-companies';
import { PublicProfiles, Sources } from './public-reports';
import { Icon, type Navigation, Sidebar } from './sidebar';

export function Shell({
  navigation,
  adapter,
  publicResearch = false,
  binding,
  saved: mode,
}: {
  publicResearch?: boolean;
  binding?: string;
  saved?: 'reviewer' | 'member';
  navigation?: Navigation;
  adapter?: ViewAdapter;
}) {
  const path = usePathname();
  // Server-rendered text would otherwise accept keystrokes before Enter can submit.
  const [interactive, setInteractive] = useState(false);
  useEffect(() => {
    setInteractive(true);
    // Revalidate after history restoration, including after a sign-out.
    function restored(event: PageTransitionEvent) {
      if (event.persisted) location.reload();
    }
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);
  const delivery = path === '/current-engagements' || path === '/engagement-details';
  const pageName = delivery ? 'Current Engagements' : 'Customer Profiles';
  const profiles =
    delivery || path === '/customer-profiles' || path === '/customer-profile-details';
  const [query, setQuery] = useState('');
  const account = useRef<HTMLDialogElement>(null);
  const [archived, setArchived] = useState(false);

  const [menu, setMenu] = useState(false);
  const [draft, setDraft] = useState('');
  const enabled = publicResearch && !adapter;
  const saved = enabled && binding ? mode : undefined;
  const workspace = useMemo<ViewAdapter | undefined>(
    () =>
      saved && binding
        ? (request, signal) =>
            boundRequest<ViewResult>({ action: 'workspace', request }, signal, binding)
        : undefined,
    [saved, binding],
  );
  const [hidden, hideWorkspace] = useState(false);
  useEffect(() => {
    if (!workspace) return;
    const visibility = () => hideWorkspace(document.hidden);
    visibility();
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, [workspace]);
  const [internal, setInternal] = useState(false);
  useEffect(() => {
    if (!profiles) return;
    const params = new URLSearchParams(location.search);
    setInternal(
      params.has('selection') ||
        params.get('scope') === 'delivery' ||
        location.hash.startsWith('#workload-'),
    );
  }, [profiles]);
  const conversation = useConversation(adapter ?? workspace, enabled, saved ? binding : undefined);
  const [manageId, edit] = useState<string>();
  const manage = conversation.threads.find((t) => t.id === manageId);
  useEffect(() => {
    if (!manage) edit(undefined);
  }, [manage]);
  const [pendingContext, setPendingContext] = useState(0);
  const [queue, review] = useState(false);
  const isReviewer = saved === 'reviewer';
  const reviewing = queue && isReviewer && !!binding;
  useEffect(() => {
    if (!isReviewer || !binding || reviewing) return;
    let active: AbortController | undefined;
    function refresh() {
      active?.abort();
      setPendingContext(0);
      if (document.hidden || !binding) return;
      const request = new AbortController();
      active = request;
      void historyRequest(
        { action: 'pendingCount' },
        AbortSignal.any([request.signal, AbortSignal.timeout(6000)]),
        binding,
      )
        .then(({ pendingCount }) => {
          if (!request.signal.aborted && !document.hidden) setPendingContext(pendingCount ?? 0);
        })
        .catch(() => {
          if (!request.signal.aborted) setPendingContext(0);
        });
    }
    refresh();
    const timer = window.setInterval(refresh, 45000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [isReviewer, binding, reviewing]);
  const current = conversation.threads.find((t) => t.id === conversation.selected);

  const { messages, busy } = conversation;
  useEffect(() => {
    if (!messages.length) setArchived(false);
  }, [messages.length]);
  const [popup, toggle] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const log = useRef<HTMLDivElement>(null);
  function reset() {
    review(false);
    conversation.reset();
    if (profiles) {
      location.assign('/');
      return;
    }
    setDraft('');
    setQuery('');

    setMenu(false);
    requestAnimationFrame(() => editor.current?.focus());
  }
  function dismiss() {
    setMenu(false);
    requestAnimationFrame(() => opener.current?.focus());
  }
  const overflow = Array.from(draft.trim()).length > 2000;
  // The screen can only prepare visible text. Sending and confirming remain
  // separate user actions and the server resolves the target again.
  const prepareReview =
    (adapter || workspace) && !busy && !draft && !conversation.review
      ? (text: string) => {
          setDraft(text);
          toggle(true);
          requestAnimationFrame(() => editor.current?.focus());
        }
      : undefined;
  function send() {
    const question = draft.trim();
    if (!question || overflow || busy || (saved && current?.archived)) return;
    void conversation.ask(question);
    setDraft('');
    editor.current?.focus();
    requestAnimationFrame(() => log.current?.scrollTo(0, log.current.scrollHeight));
  }
  useEffect(() => {
    if (enabled && messages.length)
      log.current?.lastElementChild?.scrollIntoView({ block: 'start' });
  }, [enabled, messages]);
  useEffect(() => {
    if (!menu) return;
    closer.current?.focus();
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenu(false);
        requestAnimationFrame(() => opener.current?.focus());
      }
    }
    const desktop = matchMedia('(min-width: 841px)');
    const resize = () => {
      if (desktop.matches) setMenu(false);
    };
    desktop.addEventListener('change', resize);
    document.addEventListener('keydown', key);
    return () => {
      desktop.removeEventListener('change', resize);
      document.removeEventListener('keydown', key);
    };
  }, [menu]);
  return (
    <main className="shell" data-drawer={menu ? 'open' : 'closed'}>
      <aside id="sidebar" aria-label="Turas Sidebar">
        <div className="brand">
          <button type="button" aria-label="Turas · Chat Home" onClick={reset}>
            <svg aria-hidden="true" width="27" height="24" viewBox="0 0 27 24">
              <path d="M13.5 0 27 23.35H0Z" fill="currentColor" />
            </svg>
            Turas
          </button>
          <button
            type="button"
            className="mobile"
            ref={closer}
            aria-label="Close Sidebar"
            onClick={dismiss}
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="tools">
          <button type="button" onClick={reset}>
            <Icon name="plus" />
            New Chat
          </button>
          <label>
            <Icon name="search" />
            <input
              placeholder="Search Chats"
              aria-label="Search Chats"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              disabled={!navigation && !enabled}
            />
          </label>
        </div>
        {enabled && (
          <Sidebar
            query={query}
            navigation={{
              items: isReviewer
                ? ['Current Engagements', 'Customer Profiles', 'Context Management']
                : saved
                  ? ['Current Engagements', 'Customer Profiles']
                  : ['Customer Profiles'],
              pendingContext,
              active: reviewing
                ? 'Context Management'
                : delivery && saved
                  ? 'Current Engagements'
                  : profiles && !delivery
                    ? 'Customer Profiles'
                    : undefined,
              select: (item) => {
                if (item === 'Context Management') {
                  setMenu(false);
                  toggle(false);
                  review(true);
                } else
                  location.assign(
                    item === 'Current Engagements' ? '/current-engagements' : '/customer-profiles',
                  );
              },
              account: {
                name: 'Turas',
                initials: 'T',
                role: isReviewer ? 'Admin' : 'Build account',
              },
              settings: () => account.current?.showModal(),
              threads: saved
                ? conversation.threads
                : messages.length
                  ? [{ id: 'current', title: 'Current conversation', archived }]
                  : [],
              manage: saved ? (thread) => edit(thread.id) : undefined,
              current: saved ? conversation.selected : messages.length ? 'current' : undefined,
              open: (id) => {
                review(false);
                if (saved) {
                  conversation.reopen(id);
                  setDraft('');
                }
                setMenu(false);
                if (profiles) toggle(true);
                requestAnimationFrame(() => editor.current?.focus());
              },
              archive: saved ? conversation.archive : (_, value) => setArchived(value),
            }}
          />
        )}
        {navigation && (
          <Sidebar
            navigation={{
              ...navigation,
              threads: [...conversation.threads, ...navigation.threads],
              current: conversation.selected ?? navigation.current,
              select(item) {
                if (menu) dismiss();
                navigation.select(item);
              },
              open(id) {
                setMenu(false);
                setDraft('');
                if (profiles) toggle(true);
                if (conversation.threads.some((t) => t.id === id)) conversation.reopen(id);
                else {
                  conversation.reset();
                  navigation.open(id);
                  void conversation.ask('What is a rollback?');
                }
              },
              archive(id, archived) {
                if (conversation.threads.some((t) => t.id === id))
                  conversation.archive(id, archived);
                else navigation.archive(id, archived);
              },
            }}
            query={query}
          />
        )}
      </aside>
      {enabled && saved && manage && (
        <ManageChat thread={manage} close={() => edit(undefined)} save={conversation.sync} />
      )}
      {reviewing && (
        <ReviewSources
          inert={menu}
          pendingChanged={setPendingContext}
          binding={binding}
          close={() => review(false)}
          updated={() => {
            conversation.reset();
            void conversation.sync({ action: 'list' });
          }}
        />
      )}
      {enabled && (
        <dialog
          onClose={() => document.getElementById('chatAccount')?.focus()}
          ref={account}
          className="cpAccount"
          aria-label="Account"
        >
          <h2>Account</h2>
          <p>Build account · Public research</p>
          <p>
            {saved
              ? 'Conversations are saved to this account until deleted. Updated or removed research is marked in the original conversation.'
              : 'Chat history is limited to this page. Leaving the page clears the conversation.'}
          </p>
          <div className="ceBetween">
            <form method="post" action="/session" onSubmit={conversation.reset}>
              <button type="submit" name="action" value="logout">
                Sign out
              </button>
            </form>
            <button type="button" onClick={() => account.current?.close()}>
              Close
            </button>
          </div>
        </dialog>
      )}
      {menu && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Dismiss menu"
          className="scrim"
          onClick={dismiss}
        />
      )}
      <header inert={menu}>
        <button
          type="button"
          aria-label="Open Menu"
          aria-expanded={menu}
          className="mobile"
          ref={opener}
          onClick={() => setMenu(true)}
        >
          <Icon name="menu" />
        </button>
        <span className={reviewing || delivery || (profiles && enabled) ? 'ceCrumb' : undefined}>
          {reviewing ? (
            <>
              <span>Administration / </span>
              <strong>Context Management</strong>
            </>
          ) : profiles && (navigation || enabled) ? (
            <>
              <span>Delivery / </span>
              <strong>{pageName}</strong>
            </>
          ) : profiles ? (
            pageName
          ) : (
            'New Chat'
          )}
        </span>
        {navigation && adapter && <small className="cpSample">Sample Data</small>}
        {workspace && profiles && !delivery && !reviewing && (
          <a
            className="ceBack"
            aria-label={internal ? 'Public research' : 'Delivery workloads'}
            title={internal ? 'Public research' : 'Delivery workloads'}
            href={internal ? '/customer-profiles' : '/customer-profiles?scope=delivery'}
          >
            <Icon name={internal ? 'search' : 'engagements'} />
            <span>{internal ? 'Public research' : 'Delivery workloads'}</span>
          </a>
        )}
        <Appearance />
        {!navigation && !enabled && (
          <form className="logout" method="post" action="/session">
            <button
              type="submit"
              name="action"
              value="logout"
              aria-label="Sign out"
              title="Sign out"
            >
              <svg
                aria-hidden="true"
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M10 4H4v16h6M10 12h11m-5-5 5 5-5 5" />
              </svg>
            </button>
          </form>
        )}
      </header>
      {!reviewing && profiles && !hidden && (
        <div className="profileViewport" inert={menu}>
          {delivery ? (
            <Engagements
              detail={path === '/engagement-details'}
              publicOnly={!!saved}
              adapter={adapter ?? workspace}
              prepareReview={prepareReview}
            />
          ) : enabled && !(workspace && internal) ? (
            <>
              <PublicProfiles
                refresh={conversation.profileRefresh}
                binding={binding}
                detail={path === '/customer-profile-details'}
              />
            </>
          ) : (
            <>
              <Profiles
                connected={!!workspace}
                detail={path === '/customer-profile-details'}
                adapter={adapter ?? workspace}
                prepareReview={prepareReview}
              />
            </>
          )}
        </div>
      )}
      {!reviewing && profiles && (
        <button
          type="button"
          className="bubble"
          aria-label={popup ? 'Close Turi' : 'Open Turi'}
          aria-expanded={popup}
          inert={menu}
          onClick={() => {
            if (popup && !saved) conversation.reset();
            toggle(!popup);
            if (!popup) requestAnimationFrame(() => editor.current?.focus());
          }}
        >
          ✦
        </button>
      )}
      {!reviewing && (!profiles || popup) && (
        <section
          inert={menu}
          id="turi"
          aria-label="Turi Chat"
          className={`${messages.length ? 'chatting' : ''} ${profiles ? 'floating' : ''}`}
        >
          <div ref={log} role="log" aria-label="Conversation">
            {conversation.notice && <p role="status">{conversation.notice}</p>}
            {saved && current?.archived && <p>Restore this conversation to continue.</p>}
            {saved && messages.length > 0 && messages.length % 40 === 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void conversation.sync({
                    action: 'open',
                    id: conversation.selected,
                    before: messages[0].id,
                  })
                }
              >
                Load earlier messages
              </button>
            )}
            {busy && <p>Checking current evidence…</p>}
            {messages.map(({ id, question, answer, ...sources }) => (
              <article key={id}>
                {question && <p>{question}</p>}
                <strong>Turi</strong>
                <p>{answer}</p>
                {enabled && <Sources {...sources} />}
                {sources.replacement && (
                  <a
                    className="source"
                    href={
                      '/customer-profile-details?company=' + encodeURIComponent(sources.replacement)
                    }
                  >
                    View updated information
                  </a>
                )}
                {saved === 'member' &&
                  sources.reports
                    ?.filter(
                      (r) =>
                        r.clip?.excerpt &&
                        [
                          'Vercel Sandbox',
                          'Next.js',
                          'Edge Config',
                          'AI SDK',
                          'Instant Rollback',
                        ].includes(r.clip.product),
                    )
                    .map((r) => (
                      <button
                        type="button"
                        disabled={busy}
                        key={r.source}
                        onClick={() =>
                          void conversation.sync({
                            action: 'suggestGuidance',
                            revision: sources.revision,
                            organization: r.organization,
                            source: r.source,
                          })
                        }
                      >
                        Suggest anonymous guidance · {r.clip?.product} · {r.clip?.time}
                      </button>
                    ))}
                {saved === 'member' &&
                  sources.reports
                    ?.filter((r) => !r.finding && publicAddress(r.source))
                    .map((r) =>
                      r.products.map((product) => (
                        <button
                          type="button"
                          disabled={busy}
                          key={r.source + product}
                          onClick={() =>
                            void conversation.sync({
                              action: 'propose',
                              revision: sources.revision,
                              organization: r.organization,
                              source: r.source,
                              product,
                            })
                          }
                        >
                          Propose {product} for review · {publicAddress(r.source)?.hostname}
                        </button>
                      )),
                    )}
              </article>
            ))}
            {conversation.review && (
              <fieldset aria-label="Review this change">
                <button type="button" onClick={() => void conversation.answerReview('confirm')}>
                  Confirm change
                </button>
                <button type="button" onClick={() => void conversation.answerReview('cancel')}>
                  Cancel change
                </button>
              </fieldset>
            )}
          </div>
          <div className="stack">
            {!messages.length && (
              <h1>
                <svg
                  aria-hidden="true"
                  width="40"
                  height="40"
                  viewBox="0 0 44 44"
                  fill="currentColor"
                >
                  <path d="M19 4C21 16 24 19 36 21C24 23 21 27 19 39C17 27 14 23 2 21C14 19 17 16 19 4Z" />
                  <path d="M34 1Q35 8 42 9Q35 10 34 17Q33 10 26 9Q33 8 34 1Z" opacity=".65" />
                </svg>
                Turi
              </h1>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                send();
              }}
            >
              <textarea
                ref={editor}
                disabled={!interactive}
                rows={1}
                aria-invalid={overflow}
                value={draft}
                aria-label="Message Turi"
                placeholder="Message Turi…"
                autoComplete="off"
                onChange={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    send();
                  }
                }}
              />
              {overflow && <p role="alert">Use 2,000 characters or fewer.</p>}
              <div className="compose">
                <button aria-label="Add Context" type="button" disabled>
                  <Icon name="plus" />
                </button>
                <label>
                  <select aria-label="Choose Chat Context" disabled>
                    <option>General</option>
                  </select>
                  <Icon name="down" />
                </label>
                <button
                  type="submit"
                  disabled={
                    !draft.trim() || overflow || busy || Boolean(saved && current?.archived)
                  }
                  aria-label="Send Message"
                >
                  <Icon name="send" />
                </button>
              </div>
            </form>
          </div>
        </section>
      )}
    </main>
  );
}
