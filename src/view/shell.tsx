'use client';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import type { ViewAdapter } from './contracts';
import { useConversation } from './conversation';
import { Profiles } from './profile';
import { type Navigation, Sidebar } from './sidebar';

const icons = {
  plus: 'M12 5v14M5 12h14',
  search: 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-2 6 6 6',
  light:
    'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  dark: 'M21 13A9 9 0 1 1 11 3a8 8 0 0 0 10 10Z',
  system: 'M3 4h18v13H3zM12 17v4m-4 0h8',
  send: 'M12 20V4m-7 7 7-7 7 7',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M5 5l14 14M5 19 19 5',
  down: 'm6 9 6 6 6-6',
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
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
      <path d={icons[name]} />
    </svg>
  );
}

const modes = ['light', 'dark', 'system'] as const;
type Mode = (typeof modes)[number];
const preference = 'turas.customer-profile.appearance';
function Appearance() {
  const [mode, setMode] = useState<Mode>('dark');
  useEffect(() => {
    try {
      const saved = localStorage.getItem(preference);
      setMode(modes.find((x) => x === saved) ?? 'dark');
    } catch {}
  }, []);
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const paint = () => {
      document.documentElement.dataset.theme =
        mode === 'system' ? (media.matches ? 'dark' : 'light') : mode;
    };
    paint();
    media.addEventListener('change', paint);
    return () => media.removeEventListener('change', paint);
  }, [mode]);
  return (
    <fieldset aria-label="Appearance">
      {modes.map((m) => {
        const label = m[0].toUpperCase() + m.slice(1);
        return (
          <label key={m} title={label}>
            <input
              type="radio"
              name="appearance"
              value={m}
              aria-label={label}
              checked={mode === m}
              onChange={() => {
                setMode(m);
                try {
                  localStorage.setItem(preference, m);
                } catch {}
              }}
            />
            <Icon name={m} />
          </label>
        );
      })}
    </fieldset>
  );
}

export function Shell({ navigation, adapter }: { navigation?: Navigation; adapter?: ViewAdapter }) {
  const path = usePathname();
  const profiles = path === '/customer-profiles' || path === '/customer-profile-details';
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState(false);
  const [draft, setDraft] = useState('');
  const conversation = useConversation(adapter);
  const { messages, busy } = conversation;
  const [popup, toggle] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const log = useRef<HTMLDivElement>(null);
  function reset() {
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
  function send() {
    const question = draft.trim();
    if (!question || overflow || busy) return;
    void conversation.ask(question);
    setDraft('');
    editor.current?.focus();
    requestAnimationFrame(() => log.current?.scrollTo(0, log.current.scrollHeight));
  }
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
              disabled={!navigation}
            />
          </label>
        </div>
        {navigation && (
          <Sidebar
            navigation={{
              ...navigation,
              threads: [...conversation.threads, ...navigation.threads],
              current: conversation.selected ?? navigation.current,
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
        <span>{profiles ? 'Customer Profiles' : 'New Chat'}</span>
        <Appearance />
      </header>
      {profiles && (
        <div className="profileViewport" inert={menu}>
          <Profiles detail={path === '/customer-profile-details'} adapter={adapter} />
        </div>
      )}
      {profiles && (
        <button
          type="button"
          className="bubble"
          aria-label={popup ? 'Close Turi' : 'Open Turi'}
          aria-expanded={popup}
          inert={menu}
          onClick={() => {
            toggle(!popup);
            if (!popup) requestAnimationFrame(() => editor.current?.focus());
          }}
        >
          ✦
        </button>
      )}
      {(!profiles || popup) && (
        <section
          inert={menu}
          id="turi"
          aria-label="Turi Chat"
          className={`${messages.length ? 'chatting' : ''} ${profiles ? 'floating' : ''}`}
        >
          <div ref={log} role="log" aria-label="Conversation">
            {busy && <p>Checking current evidence…</p>}
            {messages.map(({ id, question, answer }) => (
              <article key={id}>
                <p>{question}</p>
                <strong>Turi</strong>
                <p>{answer}</p>
              </article>
            ))}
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
                  disabled={!draft.trim() || overflow || busy}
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
