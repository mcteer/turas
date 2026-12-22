import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { createConnection } from 'node:net';
import type { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { reviewedInputs } from '../../scripts/baseline/proofs.ts';
import { record, removeOwned } from './cleanup.ts';
import type { FileBinding } from './files.ts';
import { verifyMigration } from './migrate.ts';
import { open } from './postgres.ts';
import { requireCondition as ensure, operations, type Run } from './run.ts';
import { seed } from './storage.ts';

export type Pins = { file: FileBinding; control: FileBinding };
export const channelDir = '/private/channel';
export const socketPath = `${channelDir}/reader.sock`;
const prerequisites = ['BASE03', 'BASE04', 'cleanup-a', 'cleanup-b'];
const hex = /^[0-9a-f]{32}$/;
function label(run: Run, prefix: string) {
  const values = run.verified.filter((item) => item.startsWith(prefix));
  ensure(values.length === 1);
  return values[0].slice(prefix.length);
}

/** These extra restrictions narrow an already authenticated supervisor grant. */
export function checkRole(run: Run, helper = false) {
  run.check();
  const reader = run.name === 'read-a';
  const { A, B } = run.aliases;
  ensure(
    run.mode === 'real' &&
      run.expires > Date.now() &&
      run.expires - Date.now() <= 180000 &&
      run.assignmentRevision === 1,
  );
  ensure(
    hex.test(run.run) &&
      run.start === `start-${run.run}` &&
      run.run !== A.id &&
      run.run !== B.id &&
      isDeepStrictEqual(run.target, A) &&
      A.project === 'orbstack' &&
      B.project === 'orbstack',
  );
  ensure(reader || (!helper && (run.name === 'handoff-a' || run.name === 'cleanup-handoff-a')));
  ensure(isDeepStrictEqual(run.operations.toSorted(), [...operations[run.name]].sort()));
  ensure(!run.verified.includes('revoke-delayed'));
  if (run.name !== 'cleanup-handoff-a') {
    ensure(
      [...prerequisites, `prior-${A.id}`, `prior-${B.id}`].every((key) =>
        run.verified.includes(key),
      ),
    );
    ensure(run.verified.filter((key) => key.startsWith('prior-')).length === 2);
  }
  if (reader) {
    ensure(
      run.actor === (helper ? 'local-helper' : 'local-reader') &&
        run.uid === (helper ? 1002 : 1003),
    );
    ensure(!Object.keys(run.credentials).length && run.verified.includes('handoff-a'));
    ensure(
      hex.test(label(run, 'channel-')) &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          label(run, 'file-'),
        ),
    );
  } else
    ensure(
      run.actor === 'local-operator' &&
        run.uid === 1001 &&
        run.credentials.worker &&
        Object.keys(run.credentials).length === 1,
    );
}

export function checkIsolation(run: Run) {
  for (const path of [run.target.root, run.target.journal, run.credentialRoot]) {
    try {
      fs.accessSync(path, fs.constants.X_OK);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      ensure(code === 'EACCES' || code === 'ENOENT' || code === 'ERR_ACCESS_DENIED');
      continue;
    }
    throw Error('operator directory accessible');
  }
}

// A one-use secret is supplied only in the paired root-owned grants. Bind the fixed
// request and response to the same reviewed run without sending a caller identity.
export function frame(run: Run, payload: string) {
  const context = [
    run.run,
    run.start,
    run.input,
    run.manifest.digest,
    run.fingerprint,
    label(run, 'file-'),
    run.assignmentRevision,
    payload,
  ];
  const mac = createHmac('sha256', Buffer.from(label(run, 'channel-'), 'hex'))
    .update(JSON.stringify(context))
    .digest('hex');
  return `${payload}\n${mac}`;
}
export function requestFor(run: Run) {
  return frame(run, 'sample+control');
}
export function matchFrame(received: string, expected: string) {
  const bytes = Buffer.from(received),
    wanted = Buffer.from(expected);
  ensure(bytes.length === wanted.length && timingSafeEqual(bytes, wanted));
}
export async function receive(socket: Readable) {
  const bytes = Buffer.alloc(256);
  let size = 0;
  // The helper must still send its response after the caller half-closes the request.
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    ensure(Buffer.isBuffer(chunk) && size + chunk.length <= bytes.length);
    size += chunk.copy(bytes, size);
  }
  return bytes.toString('utf8', 0, size);
}
export function checkSocket() {
  const dir = fs.lstatSync(channelDir),
    socket = fs.lstatSync(socketPath);
  ensure(dir.isDirectory() && dir.uid === 0 && dir.gid === 1003 && (dir.mode & 0o7777) === 0o710);
  ensure(
    socket.isSocket() &&
      socket.uid === 1002 &&
      socket.gid === 1003 &&
      (socket.mode & 0o7777) === 0o660,
  );
}
async function exchange(run: Run, request: string) {
  checkIsolation(run);
  checkSocket();
  const socket = createConnection(socketPath);
  const timer = setTimeout(
    () => socket.destroy(Error('reader deadline')),
    Math.min(45000, run.expires - Date.now()),
  );
  try {
    socket.end(request);
    return await receive(socket);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
export function evidence(run: Run) {
  return {
    case: run.name,
    run: run.run,
    start: run.start,
    target: run.fingerprint,
    grant: run.grant,
    manifest: run.manifest,
    input: run.input,
    mode: run.mode,
    id: run.name === 'handoff-a' ? run.start : randomUUID(),
  };
}

type Actions = {
  prepare(): Promise<Pins>;
  read(request: string): Promise<string>;
  cleanup(): Promise<boolean>;
};
export async function runHandoff(run: Run, actions: Actions) {
  checkRole(run);
  const proof = evidence(run);
  if (run.name === 'handoff-a') {
    const { file, control } = await actions.prepare();
    run.check();
    return { ...proof, file, control };
  }
  if (run.name === 'cleanup-handoff-a') {
    const controls = await actions.cleanup();
    ensure(controls === true);
    run.check();
    return { ...proof, verified: true, controls, remaining: 0 };
  }
  const response = await actions.read(requestFor(run));
  matchFrame(response, frame(run, 'processed:5:ALDER\nunavailable\nunavailable'));
  const [result, control, delayed] = response.split('\n');
  run.check();
  return { ...proof, result, control, delayed };
}

/** The dispatcher owns authentication. Neither the reader nor this module can migrate. */
export async function handoff(run: Run) {
  ensure(process.getuid?.() === run.uid && process.geteuid?.() === run.uid);
  const proof = await runHandoff(run, {
    read: (request) => exchange(run, request),
    async prepare() {
      const client = await open(run, 'worker');
      try {
        await verifyMigration(client);
        ensure(
          fs.readdirSync(run.target.root).length === 0 &&
            fs.readdirSync(run.target.journal).length === 0,
        );
        // This journal anchor refers to the independently verified original migration.
        // Only the handoff inventory is empty; never issue a new fresh-start observation.
        record(run, 'empty', {
          empty: true,
          postgres: 18,
          extension: '0.8.7',
          role: 'migrator',
          digest: reviewedInputs.migration,
          stage: 'not-started',
          revision: run.assignmentRevision,
        });
        const {
          files: [file, control],
        } = await seed(run, client);
        return { file, control };
      } finally {
        await client.end();
      }
    },
    async cleanup() {
      const client = await open(run, 'worker');
      try {
        return await removeOwned(run, client);
      } finally {
        await client.end();
      }
    },
  });
  run.check();
  console.log(JSON.stringify(proof));
  return 0;
}
