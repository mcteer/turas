import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { digest, fingerprint } from '../../scripts/baseline/evidence.ts';
import { publicInput, setupInputs } from '../../scripts/baseline/prepare.ts';
import {
  type CiApproval,
  checkManagedPlan,
  type ManagedEvidence,
  type ManagedPin,
  type ManagedPlan,
  managedReceiptDigest,
  verifyManaged,
} from './ci.ts';
import { candidateId, type openRecords, preflightId } from './records.ts';
import { attemptId, dispatchBinding, type Preflight } from './release.ts';

export type ManagedRequest = {
  approved: CiApproval | (Preflight & { invocationId: string });
  operation: string;
  plan: ManagedPlan;
  challenge: string;
  requestedAt: number;
};
type File = { path: string; content: Uint8Array };
type Command = {
  name: '/bin/bash';
  args: string[];
  cwd: '/opt/turas';
  sudo: true;
  env: Record<string, never>;
};
type Completed = { id: string; exitCode: number; stdout: string; stderr: string };
type Status = 0 | 1 | 2;
type Result =
  { state: 'published'; digest: string; status: Status } | { state: 'blocked' | 'uncertain' };
type Live = {
  id: string;
  name: string;
  projectId: string;
  image: string;
  architecture: 'amd64';
  persistent: false;
  timeout: number;
  writers: string[];
  commands: string[];
  policy: { mode: 'custom'; allowedDomains: string[] } | { mode: 'deny-all' };
  mounts: [];
  ports: [];
  credentials: [];
  snapshots: [];
  environment: Record<string, never>;
  resumed: false;
};
/** Protected host only. Admission independently binds the active task, challenge,
 * revision, plan and unexpired native grant. All I/O is bounded, abortable and
 * authenticated; mutations must never retry or resume. The host preserves the
 * complete independent observations before removal, not just command stdout. */
export type ManagedPorts = {
  records: ReturnType<typeof openRecords>;
  now(): number;
  admission(signal: AbortSignal): Promise<ManagedRequest | null>;
  files(signal: AbortSignal): Promise<readonly File[]>;
  create(name: string, plan: ManagedPlan, signal: AbortSignal): Promise<string>;
  upload(id: string, files: readonly File[], signal: AbortSignal): Promise<void>;
  command(id: string, command: Command, signal: AbortSignal): Promise<Completed>;
  deny(id: string, signal: AbortSignal): Promise<void>;
  /** Complete, sole live session; reject partial, paginated and ambiguous inventories. */
  inspect(name: string, signal: AbortSignal): Promise<Live>;
  /** Stop and remove by exact identity; for lost creation ACK reconcile by name.
   * Resolve only when no pending create, session or snapshot can remain. */
  retire(
    name: string,
    id: string | null,
    signal: AbortSignal,
  ): Promise<{ name: string; remaining: []; snapshots: [] }>;
  readback(name: string, signal: AbortSignal): Promise<Omit<ManagedEvidence, 'plan'>>;
  /** Sign once for this active task. Resolve only after authenticated acknowledgement. */
  publish(pin: ManagedPin, digest: string, status: Status, signal: AbortSignal): Promise<void>;
};
const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function check(value: unknown): asserts value {
  if (!value) throw Error('Managed checks unavailable');
}
function identity({ approved, operation, plan, challenge, requestedAt }: ManagedRequest) {
  checkManagedPlan(plan);
  check(
    fingerprint(operation) &&
      fingerprint(challenge) &&
      managedReceiptDigest(plan) === approved.qualification,
  );
  check(
    /^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(approved.ref) &&
      /^[\w-]{1,160}$/.test(approved.invocationId),
  );
  check(
    Number.isSafeInteger(requestedAt) &&
      requestedAt >= approved.issued &&
      requestedAt < approved.expires,
  );
  const attempt = attemptId(approved);
  const { invocationId: _, candidate, ...pin } = approved;
  const bindings: string[] = [];
  if ('pr' in candidate)
    bindings.push(dispatchBinding({ ...approved, candidate }, candidateId(candidate)));
  // The managed lane binds the preflight identity on every attempt (the
  // candidate is identical across a native rerun, and the binding carries the
  // attempt number); the PR lane keeps its original first-attempt binding.
  if (!('pr' in candidate) || approved.attempt === 1) {
    const { pr: __, ...first } = 'pr' in candidate ? candidate : { ...candidate, pr: undefined };
    bindings.push(dispatchBinding({ ...pin, candidate: first }, preflightId(first)));
  }
  check(bindings.length);
  const intent = sha(
    JSON.stringify(['managed-v1', operation, attempt, challenge, requestedAt, bindings]),
  );
  return { intent, attempt, bindings, name: `turas-${intent.slice(0, 56)}` };
}
function projection(files: readonly File[], pin: ManagedRequest['approved']) {
  const entries: [string, string][] = [];
  const rows = files.map(({ path, content }) => {
    check(typeof path === 'string' && publicInput(path) && content instanceof Uint8Array);
    const bytes = Buffer.from(content);
    entries.push([path, sha(bytes)]);
    return { path: `/opt/turas/${path}`, content: bytes };
  });
  check(setupInputs.every((required) => entries.some(([file]) => file === required)));
  check(
    digest(entries) === pin.candidate.projection &&
      digest(entries.filter(([file]) => !file.startsWith('src/'))) === pin.controls,
  );
  return rows;
}
async function retire(ports: Pick<ManagedPorts, 'retire'>, name: string, id: string | null) {
  // Cancellation of the task must not cancel cleanup.
  const cleanup = AbortSignal.timeout(60000);
  check(same(await ports.retire(name, id, cleanup), { name, remaining: [], snapshots: [] }));
  cleanup.throwIfAborted();
}
/** Cleanup-only recovery. A protected independent lease owner must establish
 * abandonment first. Never recreate a session or resend an ambiguous result. */
export async function recoverManaged(
  request: ManagedRequest,
  ports: Pick<ManagedPorts, 'records' | 'retire'> & {
    abandoned(signal: AbortSignal): Promise<ManagedRequest | null>;
  },
) {
  try {
    const pin = structuredClone(request),
      { intent, attempt, name } = identity(pin);
    const signal = AbortSignal.timeout(30000);
    check(same(await ports.abandoned(signal), pin));
    signal.throwIfAborted();
    check(
      ports.records.effect(intent, 'managed.intent')?.state === 'uncertain' &&
        ports.records.effect(attempt, 'managed')?.state === 'uncertain',
    );
    await retire(ports, name, null);
    return { state: 'retired' } as const;
  } catch {
    return { state: 'uncertain' } as const;
  }
}
/** One disposable session for an already reserved native attempt. No authority
 * to schedule, issue another spend, settle CI, deploy or make a release decision. */
export async function runManaged(
  request: ManagedRequest,
  ports: ManagedPorts,
  cancel?: AbortSignal,
): Promise<Result> {
  let uncertain = false;
  try {
    const pin = structuredClone(request);
    const { approved, operation, plan, challenge, requestedAt } = pin;
    const {
      teamId,
      ref,
      invocationId,
      attempt,
      controls,
      qualification,
      tools,
      suites,
      candidate,
    } = approved;
    const { intent, attempt: run, name, bindings } = identity(pin);
    const { records } = ports;
    const deadline = AbortSignal.timeout(plan.timeout);
    const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline;
    let last = requestedAt;
    // Admission and inspection are asynchronous. Check for cancellation or an
    // intervening ledger update in the same turn as each effect, not one await earlier.
    let unchanged: () => boolean;
    const guard = () => {
      signal.throwIfAborted();
      check(unchanged());
      const at = ports.now();
      check(
        Number.isSafeInteger(at) &&
          at >= last &&
          at < approved.expires &&
          at - requestedAt < plan.timeout,
      );
      last = at;
    };
    const current = async () => {
      signal.throwIfAborted();
      check(same(await ports.admission(signal), pin));
      signal.throwIfAborted();
      unchanged = records.fence();
      const native = records.effect(operation, 'native');
      check(
        native?.state === 'uncertain' &&
          native.binding &&
          bindings.includes(native.binding) &&
          native.reserved === 1 &&
          native.budget?.unit === 'attempts',
      );
      check(!records.effect(operation, 'cancel'));
      for (const ref of [
        operation,
        run,
        challenge,
        qualification,
        plan.reference,
        candidate.projection,
        controls,
        intent,
      ])
        check(records.available(ref));
      guard();
    };
    await current();
    const files = projection(await ports.files(signal), approved);
    await current();
    // Independent zero-cost uniqueness fences: changing the challenge, operation
    // or invocation after a lost ACK must not buy a replacement session.
    guard();
    records.reserve(operation, 'managed.dispatch', 0);
    records.reserve(run, 'managed', 0);
    records.reserve(challenge, 'managed.challenge', 0);
    records.reserve(intent, 'managed.intent', 0);
    await current();
    let id: string | null = null;
    const results: Completed[] = [];
    const inspect = async (deny: boolean) => {
      await current();
      const { projectId, image, timeout, writer, allow } = plan;
      check(
        same(await ports.inspect(name, signal), {
          name,
          id,
          projectId,
          image,
          architecture: 'amd64',
          persistent: false,
          timeout,
          writers: [writer],
          commands: results.map((r) => r.id),
          policy: deny ? { mode: 'deny-all' } : { mode: 'custom', allowedDomains: allow },
          mounts: [],
          ports: [],
          credentials: [],
          snapshots: [],
          environment: {},
          resumed: false,
        }),
      );
      await current();
    };
    const command = async (session: string, stage: 'prepare' | 'verify') => {
      guard();
      const result = structuredClone(
        await ports.command(
          session,
          {
            name: '/bin/bash',
            cwd: '/opt/turas',
            sudo: true,
            env: {},
            args: [
              'scripts/baseline/ci-dependencies.sh',
              `--${stage}`,
              candidate.projection,
              controls,
            ],
          },
          signal,
        ),
      );
      check(
        /^cmd_[a-zA-Z0-9]{12,64}$/.test(result.id) &&
          result.stderr === '' &&
          typeof result.stdout === 'string' &&
          Buffer.byteLength(result.stdout) <= 65536,
      );
      if (stage === 'prepare') check(result.exitCode === 0 && result.stdout === '');
      results.push(result);
    };
    guard();
    uncertain = true;
    try {
      const created = await ports.create(name, structuredClone(plan), signal);
      check(typeof created === 'string' && /^sbx_[a-zA-Z0-9]{12,64}$/.test(created));
      id = created;
      await inspect(false);
      guard();
      await ports.upload(id, files, signal);
      await inspect(false);
      await command(id, 'prepare');
      await inspect(false);
      guard();
      await ports.deny(id, signal);
      await inspect(true);
      await command(id, 'verify');
      await inspect(true);
    } finally {
      await retire(ports, name, id);
      uncertain = false;
    }
    await current();
    const evidence = structuredClone(await ports.readback(name, signal));
    await current();
    const proof: ManagedPin = {
      teamId,
      ref,
      invocationId,
      attempt,
      controls,
      qualification,
      tools,
      suites,
      head: candidate.head,
      projection: candidate.projection,
      challenge,
      requestedAt,
      resultAt: last,
    };
    const verified = verifyManaged({ ...evidence, plan }, proof);
    const { session, commands } = evidence.receipt;
    check(session.id === id && session.name === name);
    for (const [i, r] of results.entries())
      check(
        commands[i].id === r.id &&
          commands[i].exitCode === r.exitCode &&
          commands[i].output === sha(r.stdout),
      );
    const { digest, status } = verified;
    check(status === 0 || status === 1 || status === 2);
    await current();
    check(records.available(digest));
    guard();
    uncertain = true;
    await ports.publish(structuredClone(proof), digest, status, signal);
    await current();
    check(records.available(digest));
    guard();
    records.confirm(run, 'managed', digest, 0, (ref) => ref === digest);
    return { state: 'published', digest, status };
  } catch {
    return { state: uncertain ? 'uncertain' : 'blocked' };
  }
}
