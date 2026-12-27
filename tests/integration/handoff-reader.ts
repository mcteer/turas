import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from 'pg';
import { assertFrozen } from '../../scripts/baseline/storage-manifest.ts';
import { readScoped } from '../../src/server/operation.ts';
import { authenticate } from './admission.ts';
import { samples } from './fixtures.ts';
import {
  channelDir,
  checkIsolation,
  checkRole,
  checkSocket,
  evidence,
  frame,
  matchFrame,
  type Pins,
  receive,
  requestFor,
  socketPath,
} from './handoff.ts';
import { verifyMigration } from './migrate.ts';
import { open, recheck } from './postgres.ts';
import { requireCondition as ensure, type Run, sha } from './run.ts';
import { readAdapter } from './store.ts';

function checkPins(run: Run, { file, control }: Pins) {
  ensure(run.verified.includes(`file-${file.fileId}`) && file.fileId !== control.fileId);
  ensure(
    file.digest === samples[0].digest &&
      control.digest === samples[1].digest &&
      file.byteCount === 5 &&
      control.byteCount === 5,
  );
  ensure(
    file.rootDev === control.rootDev &&
      file.rootIno === control.rootIno &&
      file.ino !== control.ino,
  );
}

// Linux fdinfo exposes the access mode of the open file description. Checking
// ownership and permission bits alone would still accept an inherited O_RDWR fd.
function descriptor(fd: 3 | 4 | 5) {
  const flags = /^flags:\s+([0-7]+)$/m.exec(fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'));
  ensure(flags && (Number.parseInt(flags[1], 8) & 3) === fs.constants.O_RDONLY);
  const st = fs.fstatSync(fd, { bigint: true });
  const uid = fd === 3 ? 1002n : fd === 4 ? 1001n : 0n;
  ensure(
    st.isFile() &&
      st.uid === uid &&
      st.nlink === 1n &&
      (st.mode & 0o7777n) === 0o400n &&
      st.size > 0n &&
      st.size <= 4096n,
  );
  return st;
}
function contents(fd: 3 | 4 | 5) {
  const bytes = Buffer.alloc(Number(descriptor(fd).size));
  ensure(fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length);
  return bytes;
}

/** Only this direct helper entry owns fd 3 (reader), 4 (sample) and 5 (pins). */
export async function usingReader<T>(
  run: Run,
  use: (session: Run, pins: Pins, read: () => Buffer) => Promise<T>,
) {
  try {
    checkRole(run, true);
    const reader = contents(3).toString('utf8');
    ensure(reader && !/[\0\r\n]/.test(reader));
    const pins = JSON.parse(contents(5).toString('utf8')) as Pins;
    checkPins(run, pins);
    const { file } = pins;
    function verify() {
      const st = descriptor(4);
      ensure(
        String(st.dev) === file.dev &&
          String(st.ino) === file.ino &&
          String(st.ctimeNs) === file.ctimeNs &&
          st.size === 5n,
      );
    }
    function read() {
      run.check();
      verify();
      const bytes = contents(4);
      ensure(sha(bytes) === file.digest);
      verify();
      run.check();
      return bytes;
    }
    verify();
    return await use({ ...run, credentials: { reader } }, pins, read);
  } finally {
    try {
      fs.closeSync(4);
    } finally {
      try {
        fs.closeSync(3);
      } finally {
        fs.closeSync(5);
      }
    }
  }
}

type Resources = {
  client: Client;
  recheck: () => Promise<void>;
  read: () => Buffer;
  revoke: () => Promise<void>;
};
/** No mutable caller fields cross this boundary. Exercise denials first so the
 * authorized read's last assignment snapshot immediately precedes release. */
export async function serveRead(run: Run, request: string, pins: Pins, io: Resources) {
  checkRole(run, true);
  checkPins(run, pins);
  matchFrame(request, requestFor(run));
  async function read(which: 'control' | 'delayed' | 'sample') {
    const control = which === 'control';
    const file = control ? pins.control : pins.file;
    const binding = {
      run: run.run,
      workspace: control ? 'W2' : 'W1',
      sample: 'sample-1',
      generation: 1,
      fileId: file.fileId,
      digest: file.digest,
      actor: which === 'delayed' ? 'delayed-partner' : 'partner-1',
      assignmentRevision: run.assignmentRevision,
    };
    const adapter = readAdapter(io.client, run.target.root, file, io.recheck, run.check);
    let fetched = false,
      denied = false;
    const result = await readScoped(binding, {
      ...adapter,
      async authorize(key) {
        if (which === 'delayed' && fetched) await io.revoke();
        const allowed = await adapter.authorize(key);
        denied = !allowed;
        // Even if a control assignment appears by mistake, never look up W2.
        return !control && allowed;
      },
      read() {
        const bytes = io.read();
        fetched = true;
        return bytes;
      },
      verify() {
        io.read();
        run.check();
      },
    });
    run.check();
    if (which !== 'sample')
      ensure(denied && fetched === !control && result.status === 'unavailable');
    return result;
  }
  const control = await read('control');
  const delayed = await read('delayed');
  const sample = await read('sample');
  ensure(
    sample.status === 'processed' &&
      sample.byteCount === 5 &&
      sample.bytes.equals(Buffer.from('ALDER')),
  );
  return frame(
    run,
    `${sample.status}:${sample.byteCount}:${sample.bytes.toString('ascii')}\n${control.status}\n${delayed.status}`,
  );
}

async function waitForRevocation(run: Run) {
  const path = '/private/revoked';
  ensure(!fs.lstatSync(path, { throwIfNoEntry: false }));
  console.log('READY_REVOKE');
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    run.check();
    const marker = fs.lstatSync(path, { throwIfNoEntry: false });
    if (marker) {
      ensure(
        marker.isFile() &&
          marker.uid === 0 &&
          marker.nlink === 1 &&
          !(marker.mode & 0o022) &&
          marker.size <= 64,
      );
      ensure(fs.readFileSync(path, 'utf8').trim() === run.run);
      return;
    }
    await delay(50);
  }
  throw Error('revocation deadline');
}

// The supervisor locks the directory to 0710 before it launches the contributor.
// Accept one half-closed request only. Failure closes the socket with no payload.
async function listen(run: Run, respond: (request: string) => Promise<string>) {
  const dir = fs.lstatSync(channelDir);
  ensure(dir.isDirectory() && dir.uid === 0 && dir.gid === 1003 && (dir.mode & 0o7777) === 0o730);
  ensure(!fs.lstatSync(socketPath, { throwIfNoEntry: false }));
  const server = createServer({ allowHalfOpen: true });
  server.maxConnections = 1;
  const abort = new AbortController();
  let socket: Socket | undefined;
  const timer = setTimeout(
    () => {
      abort.abort();
      socket?.destroy();
    },
    Math.min(60000, run.expires - Date.now()),
  );
  try {
    // Create the socket with its final mode. chmod(path) could follow a
    // replacement entry in the group-writable channel directory.
    const priorUmask = process.umask(0o117);
    try {
      server.listen(socketPath);
      await once(server, 'listening', { signal: abort.signal });
    } finally {
      process.umask(priorUmask);
    }
    const entry = fs.lstatSync(socketPath);
    ensure(entry.isSocket() && (entry.mode & 0o777) === 0o660);
    console.log('READY');
    const [peer] = await once(server, 'connection', { signal: abort.signal });
    socket = peer as Socket;
    checkSocket();
    const request = await receive(socket);
    const answer = await respond(request);
    run.check();
    ensure(!abort.signal.aborted && !socket.destroyed);
    const sent = once(socket, 'finish', { signal: abort.signal });
    socket.end(answer);
    await sent;
  } finally {
    clearTimeout(timer);
    socket?.destroy();
    server.close();
  }
}

async function main() {
  const run = authenticate('read-a', assertFrozen, true);
  ensure(process.geteuid?.() === 1002 && process.getegid?.() === 1003);
  checkIsolation(run);
  await usingReader(run, async (session, pins, read) => {
    const client = await open(session, 'reader');
    try {
      await verifyMigration(client);
      await listen(run, (request) =>
        serveRead(run, request, pins, {
          client,
          read,
          recheck: () => recheck(client, session, 'reader'),
          revoke: () => waitForRevocation(run),
        }),
      );
    } finally {
      await client.end();
    }
  });
  run.check();
  console.log(
    JSON.stringify({
      ...evidence(run),
      case: 'read-control',
      control: 'unavailable',
      delayed: 'unavailable',
    }),
  );
}
if (import.meta.main)
  await main().catch(() => {
    process.exitCode = 1;
  });
