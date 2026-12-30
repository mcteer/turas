'use client';
import { usePathname } from 'next/navigation';
import { useRef, useState } from 'react';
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
    body: JSON.stringify(
      request.action === 'turn' ? { ...request, action: 'start', version: 2 } : request,
    ),
    signal,
  });
  if (!response.ok) throw Error('View unavailable');
  return response.json();
};
export function Shell() {
  const path = usePathname();
  const [active, setActive] = useState<Navigation['active']>();
  const settings = useRef<HTMLDialogElement>(null);
  const [threads, setThreads] = useState([
    { id: 'first', title: 'Rollback basics', archived: false },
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
          settings: () => settings.current?.showModal(),
        }}
      />
      <dialog ref={settings} aria-label="Account">
        <h2>Account Settings</h2>
        <p>Synthetic user · User</p>
        <button type="button" onClick={() => settings.current?.close()}>
          Close
        </button>
      </dialog>
    </>
  );
}
