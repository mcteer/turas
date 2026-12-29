'use client';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import type { ViewAdapter } from '../../src/view/contracts';
import { Shell as SharedShell } from '../../src/view/shell';
import type { Navigation } from '../../src/view/sidebar';

const read: ViewAdapter = async (request, signal) => {
  const response = await fetch('/view', {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok) throw Error('View unavailable');
  return response.json();
};
export function Shell() {
  const path = usePathname();
  const [active, setActive] = useState<Navigation['active']>();
  const [settings, setSettings] = useState(false);
  const [threads, setThreads] = useState([
    { id: 'first', title: 'Synthetic account brief', archived: false },
  ]);
  const [current, open] = useState<string>();
  return (
    <>
      <SharedShell
        adapter={read}
        navigation={{
          items: ['Customer Profiles', 'Staffing'],
          active: path.startsWith('/customer-profile') ? 'Customer Profiles' : active,
          select: (item) => {
            if (item === 'Customer Profiles') location.assign('/customer-profiles');
            else setActive(item);
          },
          account: { name: 'Synthetic user', initials: 'SU', role: 'User' },
          threads,
          open,
          current,
          archive: (id, archived) =>
            setThreads((all) => all.map((t) => (t.id === id ? { ...t, archived } : t))),
          settings: () => setSettings(true),
        }}
      />
      {settings && (
        <dialog open aria-label="Account">
          <button type="button" onClick={() => setSettings(false)}>
            Close
          </button>
        </dialog>
      )}
    </>
  );
}
