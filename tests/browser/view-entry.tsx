'use client';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { Shell as SharedShell } from '../../src/view/shell';
import type { Navigation } from '../../src/view/sidebar';
import { ContextManagement, useManager } from './context-management';
import { useProgress } from './run-client';

// Match the hosted composition root but deliberately ignore all hosted identity
// and research props. The rehearsal receives only its isolated adapters.
export function Shell(_props: React.ComponentProps<typeof SharedShell>) {
  const { manager, set } = useManager();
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
          items: manager
            ? ['Context Management', 'Staffing']
            : ['Current Engagements', 'Customer Profiles', 'Staffing'],
          pendingContext: manager?.pending,
          active:
            path === '/current-engagements' || path === '/engagement-details'
              ? 'Current Engagements'
              : path.startsWith('/customer-profile')
                ? 'Customer Profiles'
                : active,
          select: (item) => {
            if (item === 'Current Engagements') location.assign('/current-engagements');
            else if (item === 'Customer Profiles') location.assign('/customer-profiles');
            else setActive(item);
          },
          account: manager
            ? { name: 'Synthetic reviewer', initials: 'SR', role: 'Admin' }
            : { name: 'Synthetic user', initials: 'SU', role: 'User' },
          threads,
          open,
          current,
          archive: (id, archived) =>
            setThreads((all) => all.map((t) => (t.id === id ? { ...t, archived } : t))),
          settings: () => settings.current?.showModal(),
        }}
      />
      {manager && active === 'Context Management' && (
        <>
          <link rel="stylesheet" href="/context-management.css" />
          <ContextManagement session={manager} update={set} />
        </>
      )}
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
