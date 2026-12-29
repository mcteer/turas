import { createHash, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(pbkdf2);
const id = (name: string) => createHash('sha256').update(name).digest('hex');
const key = (password: string, salt: string) =>
  derive(password, Buffer.from(salt, 'hex'), 600_000, 32, 'sha256');
type Account = { name: string; password: string };

// Temporary build-site gate only. No account maps to a domain principal.
export async function provision(accounts: Account[]) {
  if (accounts.length !== 3 || new Set(accounts.map((a) => a.name)).size !== 3)
    throw Error('Three distinct accounts required');
  return (
    await Promise.all(
      accounts.map(async ({ name, password }) => {
        if (
          !name ||
          !password ||
          name.includes(':') ||
          [...(name + password)].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
          Buffer.byteLength(name + ':' + password) > 1024
        )
          throw Error('Invalid build account');
        const salt = randomBytes(16).toString('hex');
        return [id(name), salt, (await key(password, salt)).toString('hex')].join(':');
      }),
    )
  ).join(',');
}

export function localAccounts() {
  return ['ADMIN', 'USER', 'PARTNER'].map((role) => ({
    name: process.env[role + '_USERNAME'] ?? '',
    password: process.env[role + '_PASSWORD'] ?? '',
  }));
}

export async function allowed(header: string | null, config: string | undefined) {
  if (!header || header.length > 1376 || !config || config.length > 512) return false;
  const encoded = /^Basic ([a-z0-9+/]+={0,2})$/i.exec(header)?.[1];
  if (!encoded) return false;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > 1024 || bytes.toString('base64') !== encoded) return false;
  const pair = bytes.toString('utf8');
  const split = pair.indexOf(':');
  if (!bytes.equals(Buffer.from(pair)) || split < 1 || split === pair.length - 1) return false;
  const records = config.split(',');
  if (
    records.length !== 3 ||
    !records.every(
      (row) => row.length === 162 && /^[a-f0-9]{64}:[a-f0-9]{32}:[a-f0-9]{64}$/.test(row),
    )
  )
    return false;
  const entries = records.map((row) => row.split(':'));
  if (new Set(entries.map(([name]) => name)).size !== 3) return false;
  const user = id(pair.slice(0, split));
  const match = entries.find(([name]) => name === user);
  // Unknown accounts still perform a full derivation.
  const [, salt, digest] = match ?? entries[0];
  const actual = await key(pair.slice(split + 1), salt);
  return timingSafeEqual(actual, Buffer.from(digest, 'hex')) && !!match;
}

let development: Promise<string> | undefined;
export async function authenticated(header: string | null) {
  if (!header) return false;
  try {
    let config = process.env.TURAS_BUILD_ACCESS;
    if (!config && process.env.NODE_ENV === 'development' && !process.env.VERCEL) {
      development ??= provision(localAccounts());
      config = await development;
    }
    return await allowed(header, config);
  } catch {
    return false;
  }
}
