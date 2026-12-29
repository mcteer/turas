import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { authenticated } from '../access';
import { Shell } from '../view/shell';
import './shell.css';
import './profile.css';

export default async function Home() {
  // Recheck at render time even if a future route omits the proxy matcher.
  if (!(await authenticated((await headers()).get('authorization')))) notFound();
  return <Shell />;
}
