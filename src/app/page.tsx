import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  configuration,
  cookieName,
  historyAccount,
  sessionBinding,
  sessionSubject,
} from '../access';
import { Shell } from '../view/shell';
import './shell.css';
import './profile.css';

export default async function Home() {
  const ticket = (await cookies()).get(cookieName)?.value;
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
