import { connection } from 'next/server';
import { Shell } from '../view/shell';
import './shell.css';

export default async function Home() {
  await connection();
  return <Shell />;
}
