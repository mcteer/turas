import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { configuration, cookieName, previewSession, validSession } from '../../access';
import { Appearance } from '../../view/appearance';
import { Password } from '../../view/password';
import '../shell.css';

export const metadata = { title: 'Sign in · Turas' };

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const ticket = (await cookies()).get(cookieName)?.value;
  if (ticket) {
    const { bundle, secret } = await configuration();
    if (
      (await validSession(ticket, bundle, secret)) ||
      (await previewSession(ticket, (await headers()).get('host') ?? undefined))
    )
      redirect('/');
  }
  const failed = (await searchParams).error === '1';
  return (
    <main className="login">
      <div className="loginBar">
        <div className="brand">
          <svg aria-hidden="true" width="27" height="24" viewBox="0 0 27 24">
            <path d="M13.5 0 27 23.35H0Z" fill="currentColor" />
          </svg>
          Turas
        </div>
        <Appearance />
      </div>
      <svg
        className="terrain"
        aria-hidden="true"
        viewBox="0 0 1440 440"
        preserveAspectRatio="none"
        fill="none"
        stroke="currentColor"
        strokeWidth="1"
      >
        {Array.from({ length: 34 }, (_, i) => (
          <path
            key={String(i + 1)}
            d={`M-20 ${70 + i * 11} C250 ${-30 + i * 15} 410 ${455 - i * 5} 780 ${355 + i * 4} S1190 ${-45 + i * 16} 1480 ${110 + i * 8}`}
          />
        ))}
      </svg>
      <form method="post" action="/session" className="loginForm">
        <h1>Sign in to Turas</h1>
        <label htmlFor="username">Username</label>
        <input
          id="username"
          name="username"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          maxLength={1024}
        />
        <Password />
        {failed && <p role="alert">Check your username and password and try again.</p>}
        <button type="submit">
          Sign in{' '}
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M4 12h16m-6-6 6 6-6 6" />
          </svg>
        </button>
      </form>
    </main>
  );
}
