'use client';
import { useState } from 'react';

const icons = {
  chat: 'M21 11.5a9 9 0 0 1-12.5 8.3L3 21l1.2-5.5A9 9 0 1 1 21 11.5Z',
  settings: 'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 4h4v4H7zM13 10h4v4h-4zM7 16h4v4H7z',
  sort: 'm8 9 4-4 4 4m-8 6 4 4 4-4',
  'Artifact Creator': 'M14 2H6q-2 0-2 2v16q0 2 2 2h12q2 0 2-2V8zM14 2v6h6M8 12h8M8 16h6',
  'Current Engagements':
    'M8 7V4q0-1 1-1h6q1 0 1 1v3M4 7h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V9q0-2 2-2M2 12q10 4 20 0M12 13v3',
  'Customer Profiles':
    'M2 21h20M4 21V4q0-2 2-2h7q2 0 2 2v17M15 9h4q1 0 1 2v10M8 6h3M8 10h3M8 14h3M9 21v-3h2v3',
  'Engagement Planning':
    'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2M7 3v5M17 3v5M3 11h18M8 15h2M14 15h2M8 18h2',
  Financials: 'M3 3v17h18M7 15l5-5 3 3 6-8M16 5h5v5',
  'Product Feedback':
    'M5 3.5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9L4 21v-3.8a2 2 0 0 1-1-1.7v-10a2 2 0 0 1 2-2ZM7.5 8.5h9m-9 4h6',
  'Context Management': 'M12 6Q7 2 2 5v14q5-3 10 1 5-4 10-1V5q-5-3-10 1v14',
  Staffing:
    'M13 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M2 21v-2q0-4 5-4h4q5 0 5 4v2M17 4q6 4 0 8M19 15q3 1 3 6',
  'User Access': 'M12 2l9 4v6q0 6-9 10-9-4-9-10V6zM8 12l3 3 5-6',

  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  products: 'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
  maturity: 'M3 20V14M9 20V10M15 20V6M21 20V2',
  engagements:
    'M9 6V4q0-2 2-2h2q2 0 2 2v2 M4 6h16q2 0 2 2v11q0 2-2 2H4q-2 0-2-2V8q0-2 2-2z M7 6v15M17 6v15',
  sentiment: 'M21 15a3 3 0 0 1-3 3H9l-6 4V6q0-3 3-3h12q3 0 3 3zM8 9h8M8 13h5',
  tasks: 'M3 6l2 2 3-4m3 2h10M3 14l2 2 3-4m3 2h10M11 20h10',
  check: 'M5 12l5 5L20 7',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
  back: 'M20 12H4m7 7-7-7 7-7',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6M8 12h8M8 16h6',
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
export function Icon({ name }: { name: keyof typeof icons }) {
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

const sections = [
  [
    'Delivery',
    [
      'Artifact Creator',
      'Current Engagements',
      'Customer Profiles',
      'Engagement Planning',
      'Financials',
      'Product Feedback',
    ],
  ],
  ['Administration', ['Context Management', 'Staffing', 'User Access']],
] as const;
export type Item = (typeof sections)[number][1][number];
type Thread = { id: string; title: string; archived: boolean };
export type Navigation = {
  items: readonly Item[];
  active?: Item;
  pendingContext?: number;
  account: { name: string; role: string; initials: string };
  threads: readonly Thread[];
  current?: string;
  select(item: Item): void;
  open(id: string): void;
  archive(id: string, archived: boolean): void;
  manage?(thread: Thread): void;
  settings(): void;
};

export function Sidebar({ navigation, query }: { navigation: Navigation; query: string }) {
  const [archived, setArchived] = useState(false);
  const [selected, setSelected] = useState<string>();
  const { account, threads } = navigation;
  const count = navigation.pendingContext ?? 0;
  const pending =
    account.role === 'Admin' && Number.isSafeInteger(count) && count > 0
      ? `${count} ${count === 1 ? 'submission' : 'submissions'} pending review`
      : undefined;
  const visible = threads.filter(
    (t) => t.archived === archived && t.title.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <div className="scroll">
        <div id="sections">
          {sections.map(([heading, items]) => {
            const allowed = items.filter(
              (item) =>
                navigation.items.includes(item) &&
                (item !== 'Context Management' || account.role === 'Admin'),
            );
            if (!allowed.length) return null;
            return (
              <section key={heading} className="sideGroup">
                <h2>{heading}</h2>
                {allowed.map((item) => (
                  <button
                    key={item}
                    title={item === 'Context Management' ? (pending ?? item) : undefined}
                    aria-label={
                      item === 'Context Management' && pending
                        ? `Context Management, ${pending}`
                        : undefined
                    }
                    type="button"
                    aria-current={navigation.active === item ? 'page' : undefined}
                    onClick={() => navigation.select(item)}
                  >
                    <Icon name={item} />
                    {item}
                    {item === 'Context Management' && pending && (
                      <span aria-hidden="true" id="cmPendingCount">
                        {count}
                      </span>
                    )}
                  </button>
                ))}
              </section>
            );
          })}
        </div>
        <div className="history">
          <div className="switch">
            <button type="button" aria-pressed={!archived} onClick={() => setArchived(false)}>
              Recent Chats
            </button>
            <button type="button" aria-pressed={archived} onClick={() => setArchived(true)}>
              Archived
            </button>
          </div>
          <div id="historyItems">
            {visible.map((t) => (
              <div key={t.id} className="thread">
                <button
                  type="button"
                  aria-current={navigation.current === t.id ? 'true' : undefined}
                  onClick={() => navigation.open(t.id)}
                >
                  <Icon name="chat" />
                  <span>{t.title}</span>
                </button>
                <button
                  type="button"
                  aria-label="Chat options"
                  aria-expanded={selected === t.id}
                  onClick={() =>
                    navigation.manage
                      ? navigation.manage(t)
                      : setSelected(selected === t.id ? undefined : t.id)
                  }
                >
                  ⋯
                </button>
                {selected === t.id && (
                  <button
                    type="button"
                    onClick={() => {
                      navigation.archive(t.id, !archived);
                      setSelected(undefined);
                    }}
                  >
                    {archived ? 'Restore' : 'Archive'}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
      <button type="button" id="chatAccount" onClick={navigation.settings}>
        <span>{account.initials}</span>
        <span>
          {account.name}
          <small>{account.role}</small>
        </span>
        <Icon name="settings" />
      </button>
    </>
  );
}
