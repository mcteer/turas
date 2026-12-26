/**
 * Live @vercel/sandbox transport for the protected managed host.
 *
 * Mutations use the SDK's typed surface (the exact paths proven live by
 * `tests/sdk-smoke.ts`); reads use the raw authenticated API in the shapes
 * proven by probes 1–4, because the SDK does not expose the session command
 * inventory or the raw session timestamps. Every request is single-send,
 * abortable, redirect-rejecting and byte-capped. No request ever retries.
 */
import { Sandbox } from '@vercel/sandbox';
import type {
  CommandResult,
  CreateObservation,
  GuestCommand,
  GuestFile,
  ProviderCommand,
  SandboxTransport,
  SessionObservation,
} from './transport.ts';
import { isDenyAllPolicy } from './transport.ts';
import type { VercelCredentials } from './vercel-auth.ts';

const API = 'https://api.vercel.com';
const MAX_BYTES = 8 * 1024 * 1024;

function fail(message: string): never {
  throw Error(`Sandbox transport: ${message}`);
}

export class SdkTransport implements SandboxTransport {
  #credentials: VercelCredentials;
  #instances = new Map<string, Sandbox>();

  constructor(credentials: VercelCredentials) {
    this.#credentials = { ...credentials };
  }

  async #raw(path: string, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    // Sandbox resources are team-scoped like every other Vercel CI resource:
    // without the owning teamId the API answers 404, which this reader maps
    // to "absent" and would silently corrupt creation observations.
    const url = new URL(`${API}${path}`);
    if (path.startsWith('/v2/sandboxes')) url.searchParams.set('teamId', this.#credentials.teamId);
    const response = await fetch(url.toString(), {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${this.#credentials.token}`,
        accept: 'application/json',
        'accept-encoding': 'identity',
        'user-agent': 'turas-managed-host',
      },
    });
    if (response.status === 404) return null;
    if (!response.ok) fail(`GET ${path} returned ${response.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_BYTES) fail(`GET ${path} exceeded the byte cap`);
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  }

  async user(signal: AbortSignal): Promise<string> {
    const value = (await this.#raw('/v2/user', signal)) as { user?: { username?: unknown } };
    const username = value?.user?.username;
    if (typeof username !== 'string' || !/^[\w-]{1,128}$/.test(username))
      fail('user identity unavailable');
    return username;
  }

  async #session(name: string, signal: AbortSignal) {
    const { projectId } = this.#credentials;
    const value = (await this.#raw(
      `/v2/sandboxes/${encodeURIComponent(name)}?projectId=${encodeURIComponent(projectId)}`,
      signal,
    )) as {
      resumed?: boolean;
      sandbox?: Record<string, unknown>;
      session?: Record<string, unknown> | null;
    } | null;
    if (value === null) return null;
    const session = value.session;
    if (!session || typeof session.id !== 'string') fail(`session observation for ${name}`);
    // The provider splits one observation across two records: identity and
    // resource fields (name, image, persistent) live on the sandbox record;
    // the session record carries the runtime fields. Flatten both so the
    // SessionObservation contract holds. Missing fields stay undefined and
    // fail closed at the port layer instead of passing silently.
    const sandbox = value.sandbox;
    return {
      ...session,
      name: sandbox?.name ?? session.sourceSandboxName,
      image: sandbox?.image,
      persistent: sandbox?.persistent,
      resumed: value.resumed,
    } as SessionObservation & { resumed: boolean };
  }

  async #instance(name: string, signal: AbortSignal): Promise<Sandbox> {
    const existing = this.#instances.get(name);
    const sandbox =
      existing ?? (await Sandbox.get({ name, ...this.#credentials, resume: false, signal }));
    if (sandbox.name !== name) fail('sandbox name mismatch');
    this.#instances.set(name, sandbox);
    return sandbox;
  }

  async create(
    name: string,
    plan: { projectId: string; image: string; timeout: number; allow: string[]; writer: string },
    signal: AbortSignal,
  ): Promise<CreateObservation> {
    if (plan.projectId !== this.#credentials.projectId) fail('plan project mismatch');
    const sandbox = await Sandbox.create({
      name,
      ...this.#credentials,
      image: plan.image,
      architecture: 'amd64',
      timeout: plan.timeout,
      persistent: false,
      networkPolicy: { allow: plan.allow },
      signal,
    });
    this.#instances.set(name, sandbox);
    const session = sandbox.currentSession();
    if (
      sandbox.image !== plan.image ||
      sandbox.architecture !== 'amd64' ||
      sandbox.persistent !== false
    )
      fail('creation echo mismatch');
    const observed = await this.#session(name, signal);
    if (!observed || observed.id !== session.sessionId) fail('creation observation mismatch');
    const writer = await this.user(signal);
    if (writer !== plan.writer) fail(`writer mismatch: ${writer}`);
    return {
      sessionId: observed.id,
      createdAt: observed.createdAt,
      startedAt: observed.startedAt,
      writer,
    };
  }

  async upload(sessionId: string, files: readonly GuestFile[], signal: AbortSignal): Promise<void> {
    const sandbox = await this.#bySession(sessionId, signal);
    const session = sandbox.currentSession();
    if (session.sessionId !== sessionId) fail('upload session mismatch');
    await session.mkDir('/opt/turas', { signal });
    await session.writeFiles(
      files.map(({ path, content }) => ({
        // The provider resolves relative paths under the session cwd
        // (/vercel); the guest contract pins the tree at /opt/turas, so
        // every upload path is made absolute against that root.
        path: path.startsWith('/') ? path : `/opt/turas/${path}`,
        content: Buffer.from(content),
        // The port contract carries bytes only; shell scripts keep the
        // executable convention, everything else is a regular file.
        mode: path.endsWith('.sh') ? 0o755 : 0o644,
      })),
      { signal },
    );
  }

  async command(
    sessionId: string,
    command: GuestCommand,
    signal: AbortSignal,
  ): Promise<CommandResult> {
    const sandbox = await this.#bySession(sessionId, signal);
    const startedAt = Date.now();
    const handle = await sandbox.runCommand({
      cmd: command.name,
      args: command.args,
      cwd: command.cwd,
      sudo: command.sudo,
      env: command.env,
      signal,
    });
    const [stdout, stderr] = await Promise.all([handle.stdout(), handle.stderr()]);
    return {
      id: handle.cmdId,
      exitCode: handle.exitCode,
      stdout,
      stderr,
      startedAt,
      // The SDK reports duration only for some completions; fall back to the
      // wall time this adapter measured around the awaited handle.
      durationMs: handle.durationMs ?? Date.now() - startedAt,
    };
  }

  async listCommands(sessionId: string, signal: AbortSignal): Promise<ProviderCommand[]> {
    const name = await this.#name(sessionId, signal);
    const value = (await this.#raw(
      `/v2/sandboxes/sessions/${encodeURIComponent(sessionId)}/cmd?project=${encodeURIComponent(
        this.#credentials.projectId,
      )}&name=${encodeURIComponent(name)}&limit=50`,
      signal,
    )) as { commands?: unknown } | null;
    if (!value || !Array.isArray(value.commands)) fail('command inventory unavailable');
    if (value.commands.length >= 50) fail('command inventory may be paginated');
    return value.commands.map((row) => {
      const entry = row as { id?: unknown; name?: unknown; exitCode?: unknown };
      if (
        typeof entry.id !== 'string' ||
        !/^cmd_[a-zA-Z0-9]{12,64}$/.test(entry.id) ||
        typeof entry.name !== 'string' ||
        (entry.exitCode !== null &&
          !(typeof entry.exitCode === 'number' && Number.isSafeInteger(entry.exitCode)))
      )
        fail('command inventory shape');
      return { id: entry.id, name: entry.name, exitCode: entry.exitCode as number | null };
    });
  }

  async deny(sessionId: string, name: string, signal: AbortSignal): Promise<void> {
    const sandbox = await this.#bySession(sessionId, signal);
    const session = sandbox.currentSession();
    if (session.sessionId !== sessionId) fail('deny session mismatch');
    await session.update({ networkPolicy: 'deny-all' }, { signal });
    // The switch propagates asynchronously; confirm it through fresh
    // authenticated reads until observed, bounded so a stuck switch fails.
    const deadline = Date.now() + 30_000;
    for (;;) {
      signal.throwIfAborted();
      const observed = await this.#session(name, signal);
      if (isDenyAllPolicy(observed?.networkPolicy)) return;
      if (Date.now() >= deadline) fail('deny-all not observed');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  async observe(name: string, signal: AbortSignal) {
    const observed = await this.#session(name, signal);
    // Deletion evicts the SDK handle, not necessarily the snapshots. Query
    // both inventories independently even when the sandbox itself is absent.
    const snapshots = await this.#inventory('snapshots', name, signal);
    const history = await this.#inventory('sessions', name, signal);
    return { removed: observed === null, session: observed, snapshots, history };
  }

  async #inventory(
    kind: 'sessions' | 'snapshots',
    name: string,
    signal: AbortSignal,
  ): Promise<unknown[]> {
    const value = (await this.#raw(
      `/v2/sandboxes/${kind}?project=${encodeURIComponent(
        this.#credentials.projectId,
      )}&name=${encodeURIComponent(name)}&limit=50`,
      signal,
    )) as {
      sessions?: unknown;
      snapshots?: unknown;
      pagination?: { count?: unknown; next?: unknown };
    } | null;
    const rows = value?.[kind];
    if (!Array.isArray(rows)) fail(`${kind} inventory unavailable`);
    if (
      rows.length >= 50 ||
      value?.pagination?.next !== null ||
      value.pagination.count !== rows.length
    )
      fail(`${kind} inventory incomplete`);
    return rows;
  }

  async stop(sessionId: string, name: string, signal: AbortSignal): Promise<number> {
    // A lost creation ACK may leave the instance cache empty.
    const sandbox = await this.#instance(name, signal);
    const session = sandbox.currentSession();
    if (session.sessionId !== sessionId) fail('stop session mismatch');
    const stopped = await sandbox.stop({ signal });
    if (stopped.id !== sessionId || stopped.status !== 'stopped' || !stopped.stoppedAt)
      fail('stop observation incomplete');
    return stopped.stoppedAt;
  }

  async remove(name: string, signal: AbortSignal): Promise<void> {
    const sandbox = await this.#instance(name, signal);
    await sandbox.delete({ signal });
    this.#instances.delete(name);
    if ((await this.#session(name, signal)) !== null) fail('removal not observed');
  }

  // Commands and uploads address the session id; the SDK addresses the
  // sandbox name. Resolve the single live name from the session inventory.
  async #name(sessionId: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    for (const [name, sandbox] of this.#instances) {
      if (sandbox.currentSession().sessionId === sessionId) return name;
    }
    fail(`unknown session ${sessionId}`);
  }
  async #bySession(sessionId: string, signal: AbortSignal): Promise<Sandbox> {
    return this.#instance(await this.#name(sessionId, signal), signal);
  }
}
