import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { configuration, cookieName, validSession } from '../access';
import { Shell } from '../view/shell';
import './shell.css';
import './profile.css';

export default async function Home() {
  const ticket = (await cookies()).get(cookieName)?.value;
  const { bundle, secret } = await configuration();
  if (!(await validSession(ticket, bundle, secret))) redirect('/login');
  const { TURAS_RESEARCH_PASSWORD, CONTEXT_API_KEY } = process.env;
  return <Shell publicResearch={Boolean(TURAS_RESEARCH_PASSWORD && CONTEXT_API_KEY)} />;
}
