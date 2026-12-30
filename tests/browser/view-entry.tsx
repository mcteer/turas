'use client';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Shell as SharedShell } from '../../src/view/shell';
import type { Navigation } from '../../src/view/sidebar';
import { useProgress } from './run-client';

export function Shell() {
  const { read, controls } = useProgress();
  const [ready, markReady] = useState(false);
  useEffect(() => markReady(true), []);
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
      {controls}
      <dialog
        data-ready={ready}
        ref={settings}
        aria-label="Account"
        onClose={() => document.getElementById('chatAccount')?.focus()}
      >
        <h2>Account Settings</h2>
        <p>Synthetic user · User</p>
        <button type="button" onClick={() => settings.current?.close()}>
          Close
        </button>
      </dialog>
    </>
  );
}
