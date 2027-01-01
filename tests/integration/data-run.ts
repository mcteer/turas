import { once } from 'node:events';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { livePackage } from '../../scripts/baseline/storage-manifest.ts';
import {
  type CustomerResult,
  type CustomerStore,
  customerService,
} from '../../src/server/data-customer.ts';
import { requireCondition as ensure, sha } from './run.ts';

const roles = {
  rollback: ['migrator'],
  inspect: ['verifier'],
  fresh: ['migrator'],
  reapply: ['migrator'],
  exercise: ['fixture', 'service', 'consumer'],
  verify: ['verifier'],
  cleanup: ['cleanup'],
  cleaned: ['verifier'],
} as const;
export type DataTarget = Readonly<{
  alias: 'rollback' | 'a' | 'b';
  container: string;
  database: string;
  host: string;
  tls: string;
}>;
export type Candidate = { run: string; input: string; storage: string; sql: string };
type Descriptor = Readonly<
  Candidate & {
    version: 'DATA-v1';
    nonce: string;
    uid: number;
    expires: number;
    fixture: 'customer-v1';
    cases: readonly string[];
    operation: keyof typeof roles;
    target: DataTarget;
    roles: readonly string[];
  }
>;
export type DataRun = Descriptor & { readonly check: () => void };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hex = /^[0-9a-f]{64}$/;

/** Pure validation does not grant access. Only the supervised main path opens a session. */
export function validateDataAdmission(
  raw: unknown,
  facts: Candidate & {
    uid: number;
    now: number;
    owner: number;
    mode: number;
    direct: boolean;
    unused: boolean;
  },
): asserts raw is Descriptor {
  const d = raw as Descriptor;
  ensure(
    facts.direct && facts.unused && facts.uid === 1001 && facts.owner === 0 && facts.mode === 0o400,
  );
  ensure(
    Number.isSafeInteger(facts.now) && Number.isSafeInteger(d.expires) && d.expires > facts.now,
  );
  ensure(typeof facts.run === 'string' && typeof d.operation === 'string');
  ensure(uuid.test(facts.run) && typeof d.nonce === 'string' && uuid.test(d.nonce));
  const { alias, container, tls } = d.target;
  ensure(
    [facts.input, facts.storage, facts.sql, container, tls].every(
      (x) => typeof x === 'string' && hex.test(x),
    ),
  );
  ensure(['rollback', 'a', 'b'].includes(alias) && Object.hasOwn(roles, d.operation));
  ensure((alias === 'rollback') === ['rollback', 'inspect'].includes(d.operation));
  ensure(
    isDeepStrictEqual(raw, {
      version: 'DATA-v1',
      run: facts.run,
      nonce: d.nonce,
      uid: facts.uid,
      expires: d.expires,
      input: facts.input,
      storage: facts.storage,
      sql: facts.sql,
      fixture: 'customer-v1',
      cases: ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04', 'DATA05'],
      operation: d.operation,
      roles: roles[d.operation],
      target: {
        alias,
        container,
        tls,
        database: `turas_${alias}`,
        host: `turas-${container.slice(0, 32)}.invalid`,
      },
    }),
  );
}

function admit() {
  ensure(process.platform === 'linux' && process.arch === 'arm64' && process.getuid?.() === 1001);
  ensure(process.execPath === '/usr/local/bin/node' && process.execArgv.length === 0);
  ensure(
    process.cwd() === '/app' &&
      process.argv.length === 2 &&
      process.argv[1] === import.meta.filename,
  );
  ensure(
    import.meta.filename === '/app/tests/integration/data-run.ts' &&
      !Object.keys(process.env).length,
  );
  const flags = /^flags:\s+([0-7]+)$/m.exec(fs.readFileSync('/proc/self/fdinfo/0', 'utf8'));
  ensure(flags && (Number.parseInt(flags[1], 8) & 3) === 0);
  const st = fs.fstatSync(0);
  ensure(st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= 4096);
  function bound() {
    const live = fs.lstatSync('/private/grant');
    ensure(live.isFile() && live.ino === st.ino && live.dev === st.dev && live.nlink === 1);
    ensure(live.uid === 0 && (live.mode & 0o7777) === 0o400 && live.ctimeMs === st.ctimeMs);
  }
  bound();
  const bytes = Buffer.alloc(st.size);
  ensure(fs.readSync(0, bytes, 0, st.size, 0) === st.size);
  const grant = sha(bytes);
  const descriptor = JSON.parse(bytes.toString('utf8'));
  validateDataAdmission(descriptor, {
    run: descriptor.run,
    ...livePackage(),
    sql: sha(fs.readFileSync('tests/integration/migrations/002-customer.sql')),
    owner: st.uid,
    mode: st.mode & 0o7777,
    uid: process.getuid(),
    now: Date.now(),
    direct: true,
    unused: true,
  });
  const journal = `/private/journal/${descriptor.nonce}`;
  if (process.connected) {
    ensure(descriptor.operation === 'exercise' && descriptor.cases.includes('DATA02'));
    const parent = `/proc/${process.ppid}`;
    ensure(
      fs.readlinkSync(`${parent}/exe`) === process.execPath && fs.statSync(parent).uid === 1001,
    );
    ensure(
      fs.readFileSync(`${parent}/cmdline`, 'utf8') ===
        `${process.execPath}\0tests/integration/data-run.ts\0`,
    );
    const inherited = fs.statSync(`${parent}/fd/0`);
    ensure(inherited.dev === st.dev && inherited.ino === st.ino);
  } else fs.writeFileSync(journal, grant, { flag: 'wx', mode: 0o400, flush: true });
  Object.freeze(descriptor.roles);
  Object.freeze(descriptor.cases);
  Object.freeze(descriptor.target);
  function check() {
    bound();
    const current = livePackage();
    ensure(current.input === descriptor.input && current.storage === descriptor.storage);
    ensure(Date.now() < descriptor.expires && fs.readFileSync(journal, 'utf8') === grant);
  }
  check();
  return { grant, run: Object.freeze({ ...descriptor, check }) };
}

const admitted = new WeakSet<DataRun>();

/** A descriptor-shaped object alone is not an execution capability. */
export function consumeAdmission(run: DataRun) {
  ensure(admitted.delete(run));
}

/** Private exit status only; the supervisor never records child errors or output on failure. */
export class RehearsalFailure extends Error {
  readonly status: number;
  constructor(status: number) {
    super('incomplete rehearsal');
    this.status = status;
  }
}

async function main() {
  try {
    const pending = process.connected ? once(process, 'message') : null;
    const { run, grant } = admit();
    admitted.add(run);
    const { executeData, executeCrash } = await import('./data-postgres.ts');
    if (pending) {
      const [job] = await pending;
      ensure(
        job?.kind === 'command' ||
          job?.kind === 'consumer' ||
          job?.kind === 'run-start' ||
          job?.kind === 'run-resume' ||
          (run.cases.includes('DATA05') &&
            ['review', 'review-posture', 'review-draft'].includes(job?.kind)),
      );
      fs.writeFileSync(`/private/journal/${run.nonce}-${job.kind}`, grant, {
        flag: 'wx',
        mode: 0o400,
        flush: true,
      });
      await executeCrash(run, job, async (pid) => {
        const reply = once(process, 'message');
        process.send?.({ stage: 'locked', pid });
        ensure((await reply)[0] === 'commit');
      });
      run.check();
      // Keep the barrier alive until the supervisor kills and reaps this process.
      process.channel?.ref();
      process.send?.('committed');
      await once(process, 'disconnect');
      throw Error('lost supervisor');
    }
    const measured = await executeData(run);
    run.check();
    // Timings vary; keep the bounded numeric measurements separate from the exact verdict.
    const { plans, portfolio, ...result } = {
      plans: undefined as number[][] | undefined,
      portfolio: undefined as number[][] | undefined,
      ...measured,
    };
    if (run.operation === 'exercise') {
      ensure(portfolio?.length === 2);
      const report = JSON.stringify({ nonce: run.nonce, grant, micros: portfolio });
      ensure(Buffer.byteLength(report) <= 512);
      fs.writeFileSync(`/private/journal/${run.nonce}-portfolio`, report, {
        flag: 'wx',
        mode: 0o400,
        flush: true,
      });
    } else ensure(portfolio === undefined);
    if (run.operation === 'verify') {
      ensure(plans?.length === 8);
      const report = JSON.stringify({ nonce: run.nonce, grant, plans });
      ensure(Buffer.byteLength(report) <= 1024);
      fs.writeFileSync(`/private/journal/${run.nonce}-plans`, report, {
        flag: 'wx',
        mode: 0o400,
        flush: true,
      });
    } else ensure(plans === undefined);
    const path = `/private/files/${run.run}`;
    if (run.operation === 'exercise')
      fs.writeFileSync(path, run.sql, { flag: 'wx', mode: 0o400, flush: true });
    const files = fs.readdirSync('/private/files');
    if (files.length) {
      ensure(files.length === 1 && files[0] === run.run);
      const st = fs.lstatSync(path);
      ensure(
        st.isFile() &&
          st.nlink === 1 &&
          st.size === 64 &&
          fs.readFileSync(path, 'utf8') === run.sql,
      );
      if (run.operation === 'cleanup') fs.unlinkSync(path);
    }
    run.check();
    process.stdout.write(
      `${JSON.stringify({ ...result, grant, files: fs.readdirSync('/private/files').length })}\n`,
    );
  } catch (error) {
    if (process.connected) process.disconnect();
    process.exitCode = error instanceof RehearsalFailure ? error.status : 2;
  }
}

if (import.meta.main) void main();

/** Synthetic adapters only. Neither transport can supply credentials or redirect the reply. */
export function controlledCallers(
  profile: CustomerStore,
  conversation: CustomerStore,
  handle: object,
) {
  const card = customerService(profile),
    chat = customerService(conversation);
  return {
    async profile(action: keyof typeof card, fields: Record<string, unknown>) {
      const answers: CustomerResult[] = [];
      await card[action](handle, { ...fields, version: 1, action }, (result) => {
        answers.push(result);
      });
      ensure(answers.length === 1);
      return answers[0];
    },
    async conversation(turn: { intent: keyof typeof chat; slots: [string, unknown][] }) {
      ensure(new Set(turn.slots.map(([key]) => key)).size === turn.slots.length);
      const request = Object.fromEntries(turn.slots);
      request.version = 1;
      request.action = turn.intent;
      let reply: CustomerResult | undefined;
      await chat[turn.intent](handle, request, (value) => {
        ensure(!reply);
        reply = value;
      });
      ensure(reply);
      return reply as CustomerResult;
    },
  };
}
