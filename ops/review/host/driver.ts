/**
 * Host driver for the protected managed execution (feature 003).
 *
 * Binds one issued grant to the live provider and runs the reserved native
 * attempt through `runManagedTask`. Every transport is injected so the whole
 * path is testable without a sandbox: the SDK transport is the default, a
 * fake `SandboxTransport` replaces it in tests, and the provider `get` port is
 * a single-send, redirect-rejecting, byte-capped authenticated fetch. The
 * driver never retries a mutation and never publishes; publication is bound
 * by `runManagedTask` around the host's `status` ports.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { CiApproval, CiPorts } from '../ci.ts';
import { runManagedTask } from '../main.ts';
import type { ManagedPorts } from '../managed.ts';
import type { StatusPorts } from '../managed-status.ts';
import { initializeRecords, openRecords, preflightId } from '../records.ts';
import { dispatchBinding } from '../release.ts';
import { materializePublicTree } from './files.ts';
import { githubStatusPorts } from './github-status.ts';
import { SdkTransport } from './sdk-transport.ts';
import type { HostStore } from './store.ts';
import type { SandboxTransport } from './transport.ts';
import { resolveCredentials, type VercelCredentials } from './vercel-auth.ts';
import { type ManagedContext, managedPorts } from './vercel-ports.ts';

const MAX_GET_BYTES = 4 * 1024 * 1024;

/** Protected, authenticated Vercel provider reads. Never retried, never
 * redirected, byte-capped before parsing; cancellation is honored. Provider
 * resources are team-scoped: every read carries the owning teamId or the API
 * answers 404 as if the resource did not exist. */
export function vercelGet(
  token: string,
  teamId: string,
  fetchImpl: typeof fetch = fetch,
): CiPorts['get'] {
  return async (path: string, signal: AbortSignal): Promise<unknown> => {
    signal.throwIfAborted();
    if (!path.startsWith('/') || path.startsWith('//') || path.split('/').includes('..'))
      throw Error(`provider path invalid: ${path}`);
    if (!/^team_[\w-]{1,128}$/.test(teamId)) throw Error(`provider team invalid: ${teamId}`);
    const url = new URL(`https://api.vercel.com${path}`);
    url.searchParams.set('teamId', teamId);
    const response = await fetchImpl(url.toString(), {
      redirect: 'error',
      signal,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'accept-encoding': 'identity',
      },
    });
    if (!response.ok) throw Error(`provider GET ${path} returned ${response.status}`);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_GET_BYTES) throw Error(`provider GET ${path} exceeded the byte cap`);
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  };
}

export type HostDriverDeps = {
  store: HostStore;
  /** Local clone the candidate head must exist in (git archive source). */
  repository: string;
  /** Repository root carrying `.vercel/project.json` and `.tools/`. */
  cwd: string;
  githubToken(): Promise<string>;
  now?(): number;
  fetchImpl?: typeof fetch;
  transport?: SandboxTransport;
  credentials?: VercelCredentials;
  /** Status port override for offline tests; defaults to the live GitHub ports. */
  status?: StatusPorts;
  timeoutMs?: number;
};

export type HostDriverResult = Awaited<ReturnType<typeof runManagedTask>>;

/** The durable ledger is created once with the store; a half-initialized pair
 * is corruption, never something to guess past. */
function openHostRecords(ledger: string, checkpoint: string) {
  const hasLedger = existsSync(ledger),
    hasCheckpoint = existsSync(checkpoint);
  if (!hasLedger && !hasCheckpoint) initializeRecords(ledger, checkpoint);
  if (hasLedger !== hasCheckpoint) throw Error('host records ledger/checkpoint mismatch');
  return openRecords(ledger, checkpoint);
}

export async function runHostDriver(deps: HostDriverDeps): Promise<HostDriverResult> {
  const now = deps.now ?? (() => Date.now());
  const grant = deps.store.loadGrant();
  if (!grant) throw Error('host driver: no active grant');
  const request = grant.request;
  const { approved, challenge, operation } = request;
  // The managed-ref flow always carries a preflight-shaped candidate; the
  // runtime identity checks in runManagedTask re-validate this shape.
  const ci = approved as CiApproval;
  const candidate = ci.candidate;
  if (candidate.repository !== 'mcteer/turas') throw Error('host driver: repository mismatch');
  // The driver must outlive the whole managed execution: the plan timeout may
  // be 30 minutes (contract maximum), so the default covers it with margin.
  const signal = AbortSignal.timeout(deps.timeoutMs ?? 1_900_000);

  const credentials = deps.credentials ?? (await resolveCredentials(deps.cwd));
  const materialized = await materializePublicTree(
    deps.repository,
    candidate.head,
    { projection: candidate.projection, controls: ci.controls },
    signal,
  );
  const records = openHostRecords(deps.store.ledgerPath, deps.store.checkpointPath);
  const status = deps.status ?? githubStatusPorts(await deps.githubToken(), deps.store);

  const context: ManagedContext = {
    teamId: ci.teamId,
    ref: ci.ref,
    head: candidate.head,
    invocationId: ci.invocationId,
    attempt: ci.attempt,
    projection: candidate.projection,
    controls: ci.controls,
    qualification: ci.qualification,
    challenge,
    plan: request.plan,
  };
  const ports = managedPorts(context, {
    transport: deps.transport ?? new SdkTransport(credentials),
    files: async () => materialized.files,
    now,
  });
  // Captured from the readback's independent retirement observation during
  // the run; consumed for count-only settlement after the terminal result.
  let retirementDigest: string | null = null;
  const host: Omit<ManagedPorts, 'publish'> & Pick<CiPorts, 'get'> & { status: typeof status } = {
    ...ports,
    records,
    async admission(current: AbortSignal) {
      current.throwIfAborted();
      const active = deps.store.loadGrant();
      if (!active) return null;
      const { request: stored } = active;
      const at = now();
      if (
        !Number.isSafeInteger(at) ||
        at < 0 ||
        stored.requestedAt < ci.issued ||
        stored.requestedAt >= ci.expires ||
        at >= ci.expires
      )
        return null;
      return stored;
    },
    get: vercelGet(credentials.token, credentials.teamId, deps.fetchImpl),
    status,
    // Retain the final observation under the challenge before the publish
    // phase re-authorizes against it: github-status authorize() reloads
    // exactly this store entry, and publishReceipt validates it with
    // verifyManaged before signing. The terminal result record below is
    // merged into this body once the run ends; it serves the publication
    // window and survives afterwards as audit/receipt evidence (D480).
    async readback(name, signal) {
      const evidence = await ports.readback(name, signal);
      deps.store.saveEvidence(challenge, { plan: request.plan, ...evidence });
      // Retain the independent shutdown observation (session stop/removal)
      // for count-only settlement of the native reservation.
      const retirement = evidence.receipt.retirement;
      if (retirement)
        retirementDigest = createHash('sha256').update(JSON.stringify(retirement)).digest('hex');
      return evidence;
    },
  };

  // Canonical budget reservation (mirrors tests/managed-fixture.ts): each
  // native attempt is bound to its dispatch identity and never re-chargeable.
  // The head scope admits the fresh attempt plus the one authorized native
  // rerun per quickstart §3.2; an unsettled (uncertain) attempt still
  // quarantines the head, and a third attempt requires a new head.
  const {
    invocationId: _invocation,
    candidate: { pr: _pr, ...cand },
    ...pin
  } = structuredClone(ci);
  const binding = dispatchBinding({ ...pin, candidate: cand }, preflightId(cand));
  records.reserveNative(operation, binding, 1, {
    unit: 'attempts',
    limit: 2,
    scope: `managed.${candidate.head}`,
  });

  const result = await runManagedTask(request, host, signal);
  // Merge, never replace: the readback receipt evidence (plan + observation)
  // must survive the run for audit and rehearsal review (D480). authorize()
  // already consumed this body during publish, so merging is safe. Runs that
  // ended before any readback (blocked/failed) keep the terminal result as
  // the whole body, preserving the pre-fix shape for those paths.
  const retainedBody = deps.store.loadEvidence(challenge);
  deps.store.saveEvidence(
    challenge,
    retainedBody && typeof retainedBody === 'object' ? { ...retainedBody, result } : result,
  );
  if (result.state === 'published' && retirementDigest) {
    // Count-only settlement: the attempt consumed its slot; the terminal
    // receipt digest and the independent shutdown observation authenticate
    // it, and the context binds the settlement to this dispatch identity.
    // The dispatch observation record already holds the publication receipt
    // digest and receipts are globally unique across effects, so the native
    // settlement charges the terminal result record itself.
    const terminalReceipt = createHash('sha256').update(JSON.stringify(result)).digest('hex');
    const context = createHash('sha256')
      .update(
        JSON.stringify([
          operation,
          challenge,
          candidate.head,
          ci.invocationId,
          ci.attempt,
          result.digest,
          result.state,
          retirementDigest,
        ]),
      )
      .digest('hex');
    try {
      records.settleNative(operation, binding, terminalReceipt, null, context, retirementDigest);
    } catch (error) {
      // A settlement gap must not invalidate a published run; the head stays
      // quarantined and the failure is surfaced for reconciliation.
      console.error('MANAGED_SETTLE_FAIL:', error instanceof Error ? error.message : error);
    }
  }
  return result;
}
