import { countTokens } from '../worker/knowledge-tokenizer.ts';
import { vectorOK } from './knowledge-jobs.ts';

export type Candidate = {
  workspace: string;
  generation: string;
  scope: string;
  revision: string;
  id: string;
  eligible: boolean;
  text: string;
  keys: string[];
  semantic: number | null;
  lexical: number;
};
export type Query = {
  workspace: string;
  generation: string;
  scopes: string[];
  query: string;
  keys: string[];
  floor: number;
};
type Hit = Pick<Candidate, 'workspace' | 'id' | 'revision' | 'scope' | 'generation'>;
const reference = ({ workspace, id, scope, generation, revision }: Candidate): Hit => ({
  workspace,
  id,
  scope,
  generation,
  revision,
});
const tie = (a: Candidate, b: Candidate) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
function validate(input: Query) {
  const query = input.query.normalize('NFC');
  if (
    !query.isWellFormed() ||
    query.includes('\0') ||
    Array.from(query).length > 500 ||
    countTokens(query) > 512 ||
    !Number.isFinite(input.floor) ||
    Math.abs(input.floor) > 1 ||
    input.keys.length > 30 ||
    (!query.trim() && !input.keys.length) ||
    input.keys.some((k) => !k.trim() || k.length > 512) ||
    input.scopes.length > 30 ||
    new Set(input.scopes).size !== input.scopes.length
  )
    throw Error('narrow request');
  return query;
}
/** Candidate scores are produced by the trusted storage reader. Never accept them from a caller. */
export function rank(rows: readonly Candidate[], input: Query) {
  const query = validate(input);
  const eligible = rows.filter(
    (r) =>
      r.eligible &&
      r.workspace === input.workspace &&
      r.generation === input.generation &&
      input.scopes.includes(r.scope),
  );
  if (new Set(eligible.map((x) => x.id)).size !== eligible.length) throw Error('ambiguous passage');
  const keyed: Hit[] = [],
    passages: (Hit & { text: string })[] = [],
    gaps = new Set<string>();
  const result = () => ({ passages, keyed, gaps: [...gaps] });
  const fits = () => Buffer.byteLength(JSON.stringify(result())) <= 24576 - 128;
  for (const key of input.keys) {
    const matches = eligible.filter((x) => x.keys.includes(key)).sort(tie);
    if (!matches.length) gaps.add('missing key');
    for (const row of matches) {
      if (keyed.some((x) => x.id === row.id)) continue;
      keyed.push(reference(row));
      if (!fits()) {
        keyed.pop();
        gaps.add('overflow');
        break;
      }
    }
  }
  const scores = new Map<Candidate, number>(),
    reserved: Candidate[] = [];
  const order = (a: Candidate, b: Candidate) =>
    (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || tie(a, b);
  if (query.trim())
    for (const scope of input.scopes) {
      const local = eligible.filter((r) => r.scope === scope);
      const lexical = local
        .filter((x) => x.lexical > 0 && Number.isFinite(x.lexical))
        .sort((a, b) => b.lexical - a.lexical || tie(a, b));
      const semantic = local
        .filter((x) => x.semantic !== null && x.semantic >= input.floor && x.semantic <= 1)
        .sort((a, b) => (b.semantic ?? 0) - (a.semantic ?? 0) || tie(a, b));
      if (local.some((x) => x.semantic === null)) gaps.add('semantic coverage');
      for (const channel of [lexical, semantic]) {
        if (channel.length > 30) gaps.add('overflow');
        channel.slice(0, 30).forEach((row, i) => {
          scores.set(row, (scores.get(row) ?? 0) + 1 / (61 + i));
        });
      }
      const best = local.filter((x) => scores.has(x)).sort(order)[0];
      if (best) reserved.push(best);
      else gaps.add('missing scope');
    }
  for (const row of new Set([...reserved.sort(order), ...[...scores.keys()].sort(order)])) {
    if (passages.length === 10 || passages.filter((x) => x.revision === row.revision).length >= 2) {
      gaps.add('overflow');
      continue;
    }
    passages.push({ ...reference(row), text: row.text });
    if (!fits()) {
      passages.pop();
      gaps.add('overflow');
    }
  }
  return result();
}

/** Offline qualification uses precomputed vectors. Filter private rows before any scoring. */
export function rankFixture(
  docs: {
    id: string;
    scope: string;
    eligible: boolean;
    text: string;
    keys: string[];
    vector?: number[];
  }[],
  input: Query,
  queryVector?: number[],
) {
  const query = validate(input);
  const terms = (s: string) => new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const words = terms(query);
  function similarity(vector?: number[]) {
    if (!vectorOK(vector) || !vectorOK(queryVector)) return null;
    let dot = 0,
      left = 0,
      right = 0;
    for (let i = 0; i < vector.length; i++) {
      const a = Math.fround(vector[i]),
        b = Math.fround(queryVector[i]);
      dot += a * b;
      left += a * a;
      right += b * b;
    }
    return Math.max(-1, Math.min(1, dot / Math.sqrt(left * right)));
  }
  return rank(
    docs
      .filter((d) => d.eligible && input.scopes.includes(d.scope))
      .map((d) => {
        const tokens = terms(d.text);
        const lexical = [...words].filter((w) => tokens.has(w)).length;
        return {
          ...d,
          workspace: input.workspace,
          generation: input.generation,
          revision: d.id,
          lexical,
          semantic: similarity(d.vector),
        };
      }),
    input,
  );
}

import type { Client } from 'pg';
import type { Audience } from './knowledge-contract.ts';
/** The service session is supervisor-bound. The DB checks each requested scope.
 * Only the trusted generation selector can provide the floor and vector. */
export async function searchKnowledge(
  client: Client,
  capability: string,
  subject: string,
  input: Query,
  vector?: number[],
) {
  const query = validate(input);
  if (
    !input.scopes.length ||
    input.scopes.some((s) => !['delivery', 'internal', 'shared'].includes(s))
  )
    throw Error('missing authority');
  const probe = vectorOK(vector) ? JSON.stringify(vector) : null;
  const rows: Candidate[] = [];
  for (const scope of input.scopes as Audience[]) {
    const result = await client.query('SELECT * FROM knowledge.search($1,$2,$3,$4,$5,$6,$7)', [
      capability,
      subject,
      scope,
      input.generation,
      query,
      probe,
      input.keys,
    ]);
    for (const r of result.rows)
      rows.push({
        workspace: input.workspace,
        generation: input.generation,
        id: r.id,
        revision: r.revision,
        scope,
        eligible: true,
        text: r.body,
        keys: r.keys,
        lexical: r.lexical,
        semantic: r.semantic,
      });
  }
  const result = rank(rows, input);
  // SQL requests a sentinel beyond the exact-key budget, even for key-only reads.
  if (result.keyed.length > 30) {
    result.keyed.length = 30;
    if (!result.gaps.includes('overflow')) result.gaps.push('overflow');
  }
  return result;
}

import { handle } from './research-contract.ts';

export type PublicObservation = {
  fresh: boolean;
  issue: string;
  observation: string;
  revision: string;
  passage: string;
  origin: string;
  verified: Date;
  status: 'affected' | 'mitigated' | 'fixed' | 'disputed' | 'unknown';
};
/** Resolve restricted history by exact issue conditions. Re-read inside
 * the delivery transaction. An empty lookup never certifies absence of risk. */
export async function publicHistory(
  client: Client,
  capability: string,
  chat: string,
  turn: string,
  generation: number,
  scope: string,
  identity: string,
): Promise<PublicObservation[]> {
  if (
    ![capability, chat, turn].every(handle) ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    generation > 2147483647 ||
    ![scope, identity].every((d) => typeof d === 'string' && /^[a-f0-9]{64}$/.test(d))
  )
    return [];
  const { rows } = await client.query<PublicObservation>(
    "SELECT issue,observation,revision,passage,origin,verified,status,fresh FROM turi_run.public_history($1,$2,$3,$4,decode($5,'hex'),decode($6,'hex'))",
    [capability, chat, turn, generation, scope, identity],
  );
  return rows;
}
