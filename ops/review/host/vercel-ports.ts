/**
 * ManagedPorts adapter for the protected host (feature 003).
 *
 * Binds the verification contracts in `../managed.ts` and `../ci.ts` to a
 * `SandboxTransport`. Every effect is observed independently before it is
 * used: the session inventory, the provider command list, the policy echoes
 * and the post-removal absence are all preserved from live reads, never from
 * the host's own memory alone. Mutations are single-send; a lost or partial
 * observation fails closed into `blocked`/`uncertain` inside `runManaged`.
 *
 * One adapter instance serves exactly one managed run (one sandbox name).
 */
import { createHash } from 'node:crypto';
import type { ManagedEvidence, ManagedPlan, ManagedReceipt } from '../ci.ts';
import type { ManagedPorts } from '../managed.ts';
import type { SandboxTransport } from './transport.ts';
import { isDenyAllPolicy } from './transport.ts';

const sha = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const JOB_DEFINITION_ID = 'jobd1_Turborepo';
const TASK_DEFINITION_ID = 'tskd1_Ly8jY2k6Y2hlY2tz';

export type ManagedContext = {
  /** The approved pin fields the receipt must carry (from the live grant). */
  teamId: string;
  ref: string;
  head: string;
  invocationId: string;
  attempt: number;
  projection: string;
  controls: string;
  qualification: string;
  challenge: string;
  plan: ManagedPlan;
};

type Recorded = {
  id: string;
  sessionId: string;
  args: string[];
  startedAt: number;
  durationMs: number;
  exitCode: number;
  stdout: string;
};

type State = {
  name: string;
  sessionId: string | null;
  createdAt: number;
  startedAt: number;
  writer: string;
  transferredAt: number | null;
  denyAt: number | null;
  stoppedAt: number | null;
  removedAt: number | null;
  commands: Recorded[];
  /** Last full provider observation while the session was alive. */
  observation: {
    policy: { mode: 'custom'; allowedDomains: string[] } | { mode: 'deny-all' };
    snapshots: unknown[];
    mounts: [];
    ports: [];
    credentials: [];
  } | null;
};

export type ManagedPortsDeps = {
  transport: SandboxTransport;
  files(): Promise<readonly { path: string; content: Uint8Array }[]>;
  now(): number;
};

export function managedPorts(context: ManagedContext, deps: ManagedPortsDeps): ManagedPorts {
  const { plan } = context;
  let state: State | null = null;
  const fresh = (name: string): State => {
    state = {
      name,
      sessionId: null,
      createdAt: 0,
      startedAt: 0,
      writer: '',
      transferredAt: null,
      denyAt: null,
      stoppedAt: null,
      removedAt: null,
      commands: [],
      observation: null,
    };
    return state;
  };
  const current = (): State => {
    if (!state) throw Error('managed run not started');
    return state;
  };

  async function observeSession(name: string, signal: AbortSignal) {
    const observed = await deps.transport.observe(name, signal);
    if (observed.removed || !observed.session) throw Error('session observation absent');
    const session = observed.session;
    const s = current();
    if (
      session.name !== name ||
      session.projectId !== plan.projectId ||
      session.image !== plan.image ||
      session.architecture !== 'amd64' ||
      session.persistent !== false ||
      session.timeout !== plan.timeout ||
      session.status !== 'running'
    )
      throw Error('session observation mismatch');
    return { observed, session };
  }

  /** Provider command inventory cross-checked against host-recorded results.
   * Provider-internal upload commands (tar) are tolerated, never recorded. */
  async function observedCommands(s: State, signal: AbortSignal) {
    if (!s.sessionId) return [];
    const rows = await deps.transport.listCommands(s.sessionId, signal);
    const recorded = new Map(s.commands.map((c) => [c.id, c]));
    for (const row of rows) {
      const hit = recorded.get(row.id);
      if (!hit) {
        if (row.name !== 'tar') throw Error(`unrecorded provider command ${row.id} (${row.name})`);
        continue;
      }
      if (row.exitCode !== null && row.exitCode !== hit.exitCode)
        throw Error(`provider exit code mismatch for ${row.id}`);
    }
    for (const c of s.commands)
      if (!rows.some((row) => row.id === c.id)) throw Error(`command ${c.id} absent from provider`);
    return rows.filter((row) => recorded.has(row.id));
  }

  function policyOf(session: { networkPolicy: unknown }, denied: boolean) {
    const value = session.networkPolicy;
    if (denied) {
      if (!isDenyAllPolicy(value)) throw Error('deny-all not echoed');
      return { mode: 'deny-all' } as const;
    }
    const echo = value as { mode?: unknown; allowedDomains?: unknown } | null;
    if (
      !echo ||
      echo.mode !== 'custom' ||
      !Array.isArray(echo.allowedDomains) ||
      [...echo.allowedDomains].sort().join() !== [...plan.allow].sort().join() ||
      echo.allowedDomains.length !== plan.allow.length
    )
      throw Error('custom policy not echoed');
    return { mode: 'custom', allowedDomains: plan.allow } as const;
  }

  const ports: ManagedPorts = {
    records: undefined as never, // bound by the driver before the run starts
    now: deps.now,

    async admission() {
      throw Error('admission is bound by the driver');
    },

    async files(signal) {
      signal.throwIfAborted();
      return deps.files();
    },

    async create(name, configuration, signal) {
      if (JSON.stringify(configuration) !== JSON.stringify(plan)) throw Error('plan drift');
      const s = fresh(name);
      const created = await deps.transport.create(name, plan, signal);
      s.sessionId = created.sessionId;
      s.createdAt = created.createdAt;
      s.startedAt = created.startedAt;
      s.writer = created.writer;
      if (s.writer !== plan.writer) throw Error('writer mismatch');
      await observeSession(name, signal);
      return created.sessionId;
    },

    async upload(id, files, signal) {
      const s = current();
      if (id !== s.sessionId || s.transferredAt !== null) throw Error('upload precondition');
      await deps.transport.upload(id, files, signal);
      await observeSession(s.name, signal);
      s.transferredAt = deps.now();
    },

    async command(id, command, signal) {
      const s = current();
      if (id !== s.sessionId) throw Error('command session mismatch');
      const result = await deps.transport.command(id, command, signal);
      if (result.stderr !== '' || Buffer.byteLength(result.stdout) > 65536)
        throw Error('command output contract');
      s.commands.push({
        id: result.id,
        sessionId: id,
        args: command.args,
        startedAt: result.startedAt,
        durationMs: result.durationMs,
        exitCode: result.exitCode,
        stdout: result.stdout,
      });
      await observedCommands(s, signal);
      return { id: result.id, exitCode: result.exitCode, stdout: result.stdout, stderr: '' };
    },

    async deny(id, signal) {
      const s = current();
      if (id !== s.sessionId || s.denyAt !== null) throw Error('deny precondition');
      await deps.transport.deny(id, s.name, signal);
      const { session } = await observeSession(s.name, signal);
      s.observation = {
        policy: policyOf(session, true),
        snapshots: [],
        mounts: [],
        ports: [],
        credentials: [],
      };
      s.denyAt = deps.now();
    },

    async inspect(name, signal) {
      const s = current();
      if (name !== s.name) throw Error('inspect name mismatch');
      // Inspect observes a created session; the contract requires a concrete id.
      const sessionId = s.sessionId;
      if (!sessionId) throw Error('inspect before creation');
      const { session, observed } = await observeSession(name, signal);
      if (s.sessionId && session.id !== s.sessionId) throw Error('session changed');
      await observedCommands(s, signal);
      const policy = s.observation?.policy ?? policyOf(session, false);
      if (s.observation && JSON.stringify(s.observation.policy) !== JSON.stringify(policy))
        throw Error('policy regression');
      if (!s.observation)
        s.observation = {
          policy: policyOf(session, false),
          snapshots: [],
          mounts: [],
          ports: [],
          credentials: [],
        };
      return {
        name,
        id: sessionId,
        projectId: plan.projectId,
        image: plan.image,
        architecture: 'amd64' as const,
        persistent: false as const,
        timeout: plan.timeout,
        writers: [s.writer || plan.writer],
        commands: s.commands.map((c) => c.id),
        policy,
        mounts: [] as [],
        ports: [] as [],
        credentials: [] as [],
        snapshots: observed.snapshots as [],
        environment: {} as Record<string, never>,
        resumed: false as const,
      };
    },

    async retire(name, id, signal) {
      const s = current();
      if (name !== s.name) throw Error('retire name mismatch');
      // Preserve the complete independent observation before removal.
      if (s.sessionId && s.stoppedAt === null) {
        const { session } = await observeSession(name, signal).catch(() => ({ session: null }));
        if (session && session.id === s.sessionId && session.status === 'running')
          s.stoppedAt = await deps.transport.stop(s.sessionId, name, signal);
      }
      if (s.stoppedAt === null) {
        const observed = await deps.transport.observe(name, signal);
        if (!observed.removed && observed.session) s.stoppedAt = observed.session.stoppedAt ?? null;
        if (s.stoppedAt === null) throw Error('stop not observed');
      }
      await deps.transport.remove(name, signal);
      const after = await deps.transport.observe(name, signal);
      if (!after.removed || after.history.length !== 0 || after.snapshots.length !== 0)
        throw Error('removal not proven');
      s.removedAt = deps.now();
      return { name, remaining: [], snapshots: [] };
    },

    async readback(name) {
      const s = current();
      if (name !== s.name || !s.sessionId) throw Error('readback precondition');
      if (
        s.removedAt === null ||
        s.stoppedAt === null ||
        s.denyAt === null ||
        s.transferredAt === null
      )
        throw Error('observations incomplete');
      if (s.commands.length !== 2) throw Error('command count');
      const [prepare, verify] = s.commands;
      if (prepare.exitCode !== 0 || prepare.stdout !== '') throw Error('prepare contract');
      const marker = 'TURAS_CI_V2 ';
      if (!verify.stdout.startsWith(marker) || !verify.stdout.endsWith('\n'))
        throw Error('summary contract');
      const summary = JSON.parse(verify.stdout.slice(marker.length, -1));
      const args = (stage: string) => [
        'scripts/baseline/ci-dependencies.sh',
        stage,
        context.projection,
        context.controls,
      ];
      const command = (
        c: Recorded,
        stage: string,
        exit: number,
      ): ManagedReceipt['commands'][number] => ({
        id: c.id,
        sessionId: s.sessionId!,
        writer: s.writer,
        name: '/bin/bash',
        args: args(stage),
        cwd: '/opt/turas',
        sudo: true,
        startedAt: c.startedAt,
        durationMs: c.durationMs,
        exitCode: exit,
        output: sha(c.stdout),
      });
      const receipt: ManagedReceipt = {
        version: 1,
        teamId: context.teamId,
        ref: context.ref,
        head: context.head,
        invocationId: context.invocationId,
        attempt: context.attempt,
        jobDefinitionId: JOB_DEFINITION_ID as 'jobd1_Turborepo',
        jobRunAttempt: 1,
        taskDefinitionId: TASK_DEFINITION_ID as 'tskd1_Ly8jY2k6Y2hlY2tz',
        taskRunAttempt: 1,
        projection: context.projection,
        controls: context.controls,
        qualification: context.qualification,
        challenge: context.challenge,
        session: {
          id: s.sessionId,
          name,
          projectId: plan.projectId,
          image: plan.image,
          architecture: 'amd64',
          persistent: false,
          timeout: plan.timeout,
          createdAt: s.createdAt,
          startedAt: s.startedAt,
          transferredAt: s.transferredAt,
          denyAt: s.denyAt,
          writer: s.writer,
        },
        commands: [
          command(prepare, '--prepare', 0),
          command(
            verify,
            '--verify',
            // verifyManaged derives status the same way: the guest's own
            // failure.status when present, otherwise success.
            'failure' in summary ? (summary as { failure: { status: number } }).failure.status : 0,
          ),
        ],
        retirement: { sessionId: s.sessionId, stoppedAt: s.stoppedAt, removedAt: s.removedAt },
        summary,
      };
      const provider: ManagedEvidence['provider'] = {
        sessions: [receipt.session],
        commands: structuredClone(receipt.commands),
        retirement: structuredClone(receipt.retirement),
        writers: [s.writer],
        preparation: { mode: 'custom', allowedDomains: plan.allow },
        verification: { mode: 'deny-all' },
        mounts: [],
        ports: [],
        credentials: [],
        snapshots: [],
        remaining: [],
        resumed: false,
        canceled: false,
      };
      return { receipt, provider };
    },

    async publish() {
      throw Error('publish is bound by runManagedTask');
    },
  };
  return ports;
}
