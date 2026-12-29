'use client';
import { useState } from 'react';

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
  account: { name: string; role: string; initials: string };
  threads: readonly Thread[];
  current?: string;
  select(item: Item): void;
  open(id: string): void;
  archive(id: string, archived: boolean): void;
  settings(): void;
};

export function Sidebar({ navigation, query }: { navigation: Navigation; query: string }) {
  const [archived, setArchived] = useState(false);
  const [selected, setSelected] = useState<string>();
  const { account, threads } = navigation;
  const visible = threads.filter(
    (t) => t.archived === archived && t.title.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <div className="scroll">
        <div id="sections">
          {sections.map(([heading, items]) => {
            const allowed = items.filter((item) => navigation.items.includes(item));
            if (!allowed.length) return null;
            return (
              <section key={heading} className="sideGroup">
                <h2>{heading}</h2>
                {allowed.map((item) => (
                  <button
                    key={item}
                    type="button"
                    aria-current={navigation.active === item ? 'page' : undefined}
                    onClick={() => navigation.select(item)}
                  >
                    {item}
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
                  {t.title}
                </button>
                <button
                  type="button"
                  aria-label="Chat options"
                  aria-expanded={selected === t.id}
                  onClick={() => setSelected(selected === t.id ? undefined : t.id)}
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
      </button>
    </>
  );
}
