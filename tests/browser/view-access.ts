// Loaded only by the isolated VIEW supervisor. No real account material is admitted.
import { randomBytes, randomUUID } from 'node:crypto';
import { provision } from '../../src/access.ts';

process.env.TURAS_SESSION_KEY = randomBytes(32).toString('hex');
const password = process.env.VIEW_RUN;
if (!password) throw Error('Missing isolated run');
process.env.TURAS_BUILD_ACCESS = await provision(
  ['reader', 'second', 'third'].map((name) => ({
    name,
    password: name === 'reader' ? password : randomUUID(),
  })),
);
