import { shape, validateEnvelope } from './data-policy.ts';

// Synthetic capability snapshots only. No account override, provider list,
// live credential or URL can be expressed by this adapter.
const designs = {
  'best-practices': {
    revision: '0.4',
    purpose: 'fixture',
    primary: 'anthropic/claude-sonnet-5.5',
    backup: 'openai/gpt-6.2-sol',
  },
  'solution-builder': {
    revision: '0.6',
    purpose: 'fixture',
    primary: 'anthropic/claude-opus-5.5',
    backup: 'openai/gpt-6.3-astra',
  },
  Turi: {
    revision: '2026-12-21',
    purpose: 'posture',
    primary: 'openai/gpt-6.2-sol',
    backup: 'anthropic/claude-sonnet-5.5',
  },
  'customer-recon': {
    revision: '0.10',
    purpose: 'fixture',
    primary: 'openai/gpt-6.3-astra',
    backup: 'anthropic/claude-opus-5.5',
  },
  'product-capabilities': {
    revision: '0.6',
    purpose: 'fixture',
    primary: 'openai/gpt-6.2-sol',
    backup: 'anthropic/claude-sonnet-5.5',
  },
} as const;
export type Owner = keyof typeof designs;
export type Slot = 'primary' | 'backup';
export type Destination = {
  owner: Owner;
  revision: string;
  slot: Slot;
  model: string;
  provider: 'openai' | 'anthropic';
  account: 'isolated';
  transport: 'controlled';
  tools: true;
  schema: 'run-v1';
  input: 'text';
  region: 'fixture';
  retention: 0;
  context: number;
  priceMicros: number;
  expires: number;
  available: true;
};
const dimensions = ['message', 'tool', 'attachment', 'history', 'source', 'derived'];
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/** Validate a server-built inventory, including transformed inputs. Only the
 * reviewed route and cost survive. Never forward the supplied metadata. */
export function admitRoute(request: unknown, route: unknown, now: number) {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !validateEnvelope(request) ||
    !validateEnvelope(route) ||
    !shape(request, ['owner', 'purpose', 'output', 'parts']) ||
    !shape(route, [
      'owner',
      'revision',
      'slot',
      'model',
      'provider',
      'account',
      'transport',
      'tools',
      'schema',
      'input',
      'region',
      'retention',
      'context',
      'priceMicros',
      'expires',
      'available',
    ])
  )
    return null;
  const { owner, slot } = route;
  if (
    typeof owner !== 'string' ||
    !Object.hasOwn(designs, owner) ||
    owner !== request.owner ||
    (slot !== 'primary' && slot !== 'backup')
  )
    return null;
  const design = designs[owner as Owner];
  const provider = design[slot].split('/')[0];
  if (
    request.purpose !== design.purpose ||
    route.revision !== design.revision ||
    route.model !== design[slot] ||
    route.provider !== provider ||
    route.account !== 'isolated' ||
    route.transport !== 'controlled' ||
    route.tools !== true ||
    route.schema !== 'run-v1' ||
    route.input !== 'text' ||
    route.region !== 'fixture' ||
    route.retention !== 0 ||
    route.available !== true ||
    !positive(route.priceMicros) ||
    !positive(route.expires) ||
    route.expires <= now ||
    !positive(route.context) ||
    !positive(request.output) ||
    !Array.isArray(request.parts) ||
    !request.parts.length
  )
    return null;
  let tokens = request.output;
  let expires = route.expires;
  for (const part of request.parts) {
    if (
      !shape(part, ['kind', 'classification', 'tokens', 'approved', 'expires']) ||
      typeof part.kind !== 'string' ||
      !dimensions.includes(part.kind) ||
      part.classification !== 'synthetic' ||
      part.approved !== true ||
      !positive(part.tokens) ||
      !positive(part.expires) ||
      part.expires <= now
    )
      return null;
    tokens += part.tokens;
    expires = Math.min(expires, part.expires);
    if (tokens > route.context) return null;
  }
  return {
    owner: owner as Owner,
    slot,
    provider,
    model: design[slot],
    priceMicros: route.priceMicros,
    expires,
    tokens,
    simulated: true,
  } as const;
}
