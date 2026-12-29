'use client';
import { useEffect, useState } from 'react';
import { Icon } from './sidebar';

const modes = ['light', 'dark', 'system'] as const;
type Mode = (typeof modes)[number];
const preference = 'turas.customer-profile.appearance';
export function Appearance() {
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
