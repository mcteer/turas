/**
 * Transport seam for the protected managed host (feature 003).
 *
 * The port adapters in `vercel-ports.ts` depend on this interface only, so the
 * full managed lifecycle is testable against a fake and the live adapter can
 * evolve without touching the verification contracts. Every operation is
 * bounded, abortable and single-send: mutations never retry or resume.
 */

export type GuestFile = { path: string; content: Uint8Array };
export type GuestCommand = {
  name: '/bin/bash';
  args: string[];
  cwd: '/opt/turas';
  sudo: true;
  env: Record<string, never>;
};
export type CommandResult = {
  id: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  startedAt: number;
  durationMs: number;
};
/** Raw authenticated session observation (provider JSON, no SDK shaping). */
export type SessionObservation = {
  id: string;
  name: string;
  projectId: string;
  image: string;
  architecture: string;
  persistent: boolean;
  timeout: number;
  status: string;
  createdAt: number;
  startedAt: number;
  networkPolicy: unknown;
  stoppedAt?: number;
};
export type ProviderCommand = { id: string; name: string; exitCode: number | null };
export type CreateObservation = {
  sessionId: string;
  createdAt: number;
  startedAt: number;
  /** Authenticated writer identity (Vercel username) at creation time. */
  writer: string;
};

export type SandboxTransport = {
  /** Authenticated Vercel username of the host credential (writer pin). */
  user(signal: AbortSignal): Promise<string>;
  create(
    name: string,
    plan: {
      projectId: string;
      image: string;
      timeout: number;
      allow: string[];
      writer: string;
    },
    signal: AbortSignal,
  ): Promise<CreateObservation>;
  upload(sessionId: string, files: readonly GuestFile[], signal: AbortSignal): Promise<void>;
  command(sessionId: string, command: GuestCommand, signal: AbortSignal): Promise<CommandResult>;
  listCommands(sessionId: string, signal: AbortSignal): Promise<ProviderCommand[]>;
  /** Switch to deny-all and confirm through a fresh authenticated read. */
  deny(sessionId: string, name: string, signal: AbortSignal): Promise<void>;
  /** Full observation for one sandbox name; `removed` when absent (404). */
  observe(
    name: string,
    signal: AbortSignal,
  ): Promise<{
    removed: boolean;
    session: SessionObservation | null;
    snapshots: unknown[];
    history: unknown[];
  }>;
  stop(sessionId: string, name: string, signal: AbortSignal): Promise<number>;
  remove(name: string, signal: AbortSignal): Promise<void>;
};

/** The provider reads a denied network policy back as {mode:'deny-all'}
 * (custom as {mode:'custom', allowedDomains}); the bare string form is
 * accepted for completeness. Anything else is not a denial. */
export function isDenyAllPolicy(value: unknown): boolean {
  return value === 'deny-all' || (value as { mode?: unknown } | null)?.mode === 'deny-all';
}