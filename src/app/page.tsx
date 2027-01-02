import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  configuration,
  cookieName,
  historyAccount,
  previewSession,
  sessionBinding,
  sessionSubject,
} from '../access';
import { Shell } from '../view/shell';
import './shell.css';
import './profile.css';

export default async function Home() {
  const ticket = (await cookies()).get(cookieName)?.value;
  if (process.env.VERCEL_ENV === 'preview') {
    if (!(await previewSession(ticket, (await headers()).get('host') ?? undefined)))
      redirect('/login');
    // The existing CI-only Preview ticket grants no database access. CI
    // intercepts the history transport in WebKit with disposable responses.
    if (ticket && (await headers()).get('x-turas-journey') === 'workspace')
      return <Shell binding={sessionBinding(ticket)} saved="member" publicResearch />;
    return <Shell />;
  }
  const { bundle, secret } = await configuration();
  const subject = await sessionSubject(ticket, bundle, secret);
  if (!ticket || !subject) redirect('/login');
  const { TURAS_RESEARCH_PASSWORD, CONTEXT_API_KEY } = process.env;
  const account = historyAccount(subject, bundle);
  return (
    <Shell
      binding={account ? sessionBinding(ticket) : undefined}
      saved={account ? (account.reviewer ? 'reviewer' : 'member') : undefined}
      publicResearch={Boolean(TURAS_RESEARCH_PASSWORD && CONTEXT_API_KEY)}
    />
  );
}
