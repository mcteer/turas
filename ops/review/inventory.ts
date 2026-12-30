import assert from 'node:assert/strict';
import { createHash, type KeyObject, verify } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { dependabotControl, knownPromptPath, publicInput } from '../../scripts/baseline/prepare.ts';
import { type Candidate, candidateId, preflightId } from './records.ts';

type File = {
  path: string;
  digest: string;
  kind: 'source' | 'instruction' | 'reference' | 'excluded';
  publish: boolean;
  mode: '100644' | '100755';
  approvedCopy?: string;
  adoptedDigest?: string;
  reason?: string;
};
type Part = { path: string; start?: number; end?: number };
type Use = { id: string; purpose: string; applicability: string; binding: string; parts: Part[] };
export type Coverage = {
  version: 2;
  repository: string;
  revision: string;
  policy: string;
  expires: number;
  files: File[];
  uses: Use[];
};
type Signed = { root: string; coverage: Coverage; signature: Buffer };
type Authority = {
  publicKey: KeyObject;
  repository: string;
  head: string;
  base: string;
  policy: string;
  now: number;
};
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const hash = (value: unknown) => sha(JSON.stringify(value));
const text = (bytes: Buffer) =>
  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const publicPath =
  /^(?:(?:src|agent|tests|scripts|ops\/(?:review|orbstack))\/|(?:\.gitignore|package(?:-lock)?\.json|biome\.json|tsconfig\.json|next\.config\.ts|turbo\.json|vercel\.json)$)/;
// Only these operator manuals belong in the public tree, never in the application.
const baselineManual = /^docs\/baseline\/(?:ci|ledger|runbook|settings|sources|toolchain)\.md$/;
function exact(value: object, keys: string) {
  assert.deepEqual(Object.keys(value).sort(), keys.split(' ').sort());
}
function safePath(path: string) {
  assert(typeof path === 'string' && path.length <= 1024);
  for (const part of path.split('/')) {
    if (path.startsWith('design-references/'))
      assert(
        part.trim() === part &&
          part.length > 0 &&
          !/[\\:]/.test(part) &&
          [...part].every((c) => c.charCodeAt(0) >= 32),
      );
    else assert(/^[A-Za-z0-9._-]+$/.test(part));
    assert(!part.endsWith('.'));
    assert(
      !/^(\.env.*|\.git|\.npmrc|\.ssh|\.vercel|\.next|\.turbo|node_modules|credentials?|secrets?|tokens?|id_rsa|id_ed25519)(\.|$)|\.(pem|key|p12|pfx)$/i.test(
        part,
      ),
    );
  }
}
/** Shared by the private inventory and Git object reader. Only reviewed code and exact controls are publishable. */
export function assertPublic(path: string, bytes: Buffer, mode?: File['mode']) {
  safePath(path);
  const manual = baselineManual.test(path);
  if (manual) assert.equal(mode, '100644');
  assert((publicPath.test(path) || manual || path === dependabotControl) && publicInput(path));
  assert(
    !/(^|\/)(design-references|private|specs|docs|dist|build|coverage|__pycache__|\.[^/]+)(\/|$)|\.(zip|tar|gz|tgz|xz|zst|bz2|rar|7z|jar|whl|pyc)$/i.test(
      path,
    ) ||
      manual ||
      path === '.gitignore' ||
      path === dependabotControl,
  );
  assert(!bytes.includes(0) && !bytes.includes(Buffer.from([80, 75, 3, 4])));
  const value = text(bytes);
  assert(
    !/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]{30,}/.test(
      value,
    ),
  );
  // Baseline replay tools and negative tests name the excluded directory; runtime code may not.
  if (
    /^(src|agent)\//.test(path) ||
    /^(next\.config\.ts|package\.json|vercel\.json|turbo\.json)$/.test(path)
  )
    assert(!/design-references/i.test(value));
}

// The root is a private, immutable snapshot, never an ordinary checkout. Check
// coverage and file identity before opening any bytes, including untracked files.
function readSnapshot(root: string, rows: File[]) {
  assert.equal(realpathSync(root), root);
  const listed = new Map<string, File>();
  const names = new Set<string>();
  for (const row of rows) {
    const { approvedCopy, adoptedDigest, reason, ...fields } = row;
    exact(fields, 'path digest kind publish mode');
    if (adoptedDigest !== undefined) assert(approvedCopy && adoptedDigest === row.digest);
    if (row.kind === 'excluded') assert(typeof reason === 'string' && reason.trim().length > 0);
    else assert(reason === undefined);
    safePath(row.path);
    // A signed private exclusion must not hide workflow controls or case aliases.
    if (/^\.github(?:\/|$)/i.test(row.path))
      assert(row.path === dependabotControl && row.kind === 'source' && row.mode === '100644');
    assert(!names.has(row.path.toLowerCase()));
    names.add(row.path.toLowerCase());
    assert(typeof row.publish === 'boolean' && /^[a-f0-9]{64}$/.test(row.digest));
    assert(['instruction', 'source', 'reference', 'excluded'].includes(row.kind));
    assert.equal(row.path.startsWith('design-references/'), row.kind === 'reference');
    if (row.kind === 'instruction') assert.equal(row.publish, domain(row.path) !== 'private');
    else assert.equal(row.publish, row.kind === 'source');
    if (row.kind === 'source') {
      // Known instruction locations cannot be downgraded to source. Embedded
      // instructions still require the independent full-source coverage.
      assert(!knownPromptPath(row.path));
    }
    if (baselineManual.test(row.path)) assert(row.kind === 'source' && row.publish);
    if (!row.publish)
      assert(!publicPath.test(row.path) && !/^(src|agent|scripts|tests|ops)\//i.test(row.path));
    listed.set(row.path, row);
  }
  const contents = new Map<string, Buffer>();
  function walk(dir: string) {
    const entries = readdirSync(join(root, dir));
    assert(entries.length > 0);
    for (const name of entries) {
      const path = dir ? `${dir}/${name}` : name;
      safePath(path);
      const file = join(root, path),
        stat = lstatSync(file);
      if (stat.isDirectory()) {
        walk(path);
        continue;
      }
      const row = listed.get(path);
      assert(row && stat.isFile() && stat.nlink === 1 && stat.size <= 64 * 1024 * 1024);
      assert.equal(row.mode, stat.mode & 0o111 ? '100755' : '100644');
      const bytes = readFileSync(file);
      assert.equal(sha(bytes), row.digest);
      if (row.publish) assertPublic(path, bytes, row.mode);
      if (row.kind === 'instruction') contents.set(path, bytes);
      listed.delete(path);
    }
  }
  walk('');
  assert.equal(listed.size, 0);
  return contents;
}

function domain(path: string) {
  if (path.startsWith('agent/')) return 'runtime';
  if (/^(ops\/review|scripts)\//.test(path)) return 'operator';
  return 'private';
}
/** Conservatively bind the installed runtime, procedures and service code.
 * Markdown wording is covered by the ordered use parts. A code change requires
 * fresh assessment even if the visible text remains byte-identical. */
export function runtimeDependencies(coverage: Coverage) {
  return hash(
    coverage.files
      .filter(({ path }) =>
        /^(?:agent\/.*\.ts$|src\/server\/|package(?:-lock)?\.json$|tsconfig\.json$)/.test(path),
      )
      .map(({ path, digest }) => [path, digest])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function classify(input: Signed, revision: string, pin: Authority) {
  const signed = JSON.stringify(input.coverage);
  assert(
    pin.publicKey.type === 'public' &&
      pin.publicKey.asymmetricKeyType === 'ed25519' &&
      verify(null, Buffer.from(signed), pin.publicKey, input.signature),
  );
  const c: Coverage = JSON.parse(signed);
  exact(c, 'version repository revision policy expires files uses');
  assert(
    c.version === 2 &&
      c.repository === pin.repository &&
      c.revision === revision &&
      c.policy === pin.policy &&
      Number.isSafeInteger(c.expires) &&
      c.expires > pin.now,
  );
  assert(Array.isArray(c.files) && Array.isArray(c.uses));
  assert(c.files.some((file) => file.publish));
  const bytes = readSnapshot(input.root, c.files);
  const used = new Set<string>();
  const uses = new Map<string, { scope: string; revision: string; paths: string[] }>();
  for (const u of c.uses) {
    exact(u, 'id purpose applicability binding parts');
    assert(typeof u.id === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(u.id) && !uses.has(u.id));
    const scope = [u.purpose, u.applicability, u.binding];
    assert(scope.every((s) => typeof s === 'string' && s.trim().length > 0));
    assert(Array.isArray(u.parts) && u.parts.length > 0);
    const paths = u.parts.map((p) => p.path);
    const location = domain(paths[0]);
    assert(paths.every((p) => domain(p) === location));
    scope.push(location);
    const parts = u.parts.map((p) => {
      const file = bytes.get(p.path);
      assert(file?.length);
      used.add(p.path);
      if (!('start' in p || 'end' in p)) {
        exact(p, 'path');
        return text(file);
      }
      exact(p, 'path start end');
      assert(/\.(tsx?|[cm]?js|py)$/.test(p.path));
      const { start, end } = p;
      assert(
        typeof start === 'number' &&
          typeof end === 'number' &&
          Number.isSafeInteger(start) &&
          Number.isSafeInteger(end) &&
          start >= 0 &&
          end > start &&
          end <= file.length,
      );
      return text(file.subarray(start, end));
    });
    uses.set(u.id, { scope: hash(scope), revision: hash([scope, parts]), paths });
  }
  assert.equal(used.size, bytes.size);
  return { files: c.files, uses, digest: sha(signed), expires: c.expires };
}

/** Compare both complete signed snapshots before projecting public bytes. No
 * source text is returned, even for a changed private harness instruction. */
export function compareInventory(base: Signed, head: Signed, pin: Authority) {
  assert(Number.isSafeInteger(pin.now) && pin.now > 0 && /^[a-f0-9]{64}$/.test(pin.policy));
  assert(
    /^[\w.-]+\/[\w.-]+$/.test(pin.repository) &&
      [pin.base, pin.head].every((s) => /^[a-f0-9]{40}$/.test(s)),
  );
  const a = classify(base, pin.base, pin),
    b = classify(head, pin.head, pin);
  const all = [...a.files, ...b.files];
  const restricted = new Set(
    all.filter((f) => !f.publish && f.kind !== 'reference').map((f) => f.digest),
  );
  const references = new Set(all.filter((f) => f.kind === 'reference').map((f) => f.digest));
  for (const row of all) {
    if (!row.publish) {
      assert(!('approvedCopy' in row));
      continue;
    }
    // A reference exception never overrides the separate private tooling boundary.
    assert(!restricted.has(row.digest));
    if (!references.has(row.digest) && !('approvedCopy' in row)) continue;
    assert(typeof row.approvedCopy === 'string');
    assert(row.approvedCopy.startsWith('design-references/') && /^(agent|src)\//.test(row.path));
    safePath(row.approvedCopy);
    assert(
      // A historical reference can be carried forward only from the signed base.
      (row.adoptedDigest === row.digest &&
        a.files.some(
          (prior) =>
            prior.path === row.path &&
            prior.approvedCopy === row.approvedCopy &&
            prior.adoptedDigest === row.digest &&
            prior.digest === row.digest,
        )) ||
        all.some(
          (f) => f.kind === 'reference' && f.path === row.approvedCopy && f.digest === row.digest,
        ),
    );
  }
  const manifest = b.files
    .filter((f) => f.publish)
    .map(({ path, digest, mode }) => ({ path, sha256: digest, mode }))
    .sort((x, y) => (x.path < y.path ? -1 : 1));
  const moves: { id: string; part: number; from: string; to: string }[] = [];
  const uses = [...new Set([...a.uses.keys(), ...b.uses.keys()])].sort().map((id) => {
    const before = a.uses.get(id),
      after = b.uses.get(id);
    if (before && after) assert.equal(domain(before.paths[0]), domain(after.paths[0]));
    before?.paths.forEach((from, part) => {
      const to = after?.paths[part];
      if (to && from !== to) moves.push({ id, part, from, to });
    });
    return {
      id,
      control: before?.revision ?? null,
      edit: after?.revision ?? null,
      scope: hash([before?.scope, after?.scope]),
    };
  });
  const ids = (selected: typeof uses) => selected.map((u) => u.id);
  return {
    inventory: hash([a.digest, b.digest]),
    expires: Math.min(a.expires, b.expires),
    manifest,
    projection: hash(manifest.map(({ path, sha256 }) => [path, sha256])),
    uses,
    moves,
    changed: ids(uses.filter((u) => u.control !== u.edit)),
    added: ids(uses.filter((u) => !u.control)),
    removed: ids(uses.filter((u) => !u.edit)),
  };
}

/** Resolve the task proof against the inventory pinned by the independently
 * authenticated candidate. The active path comes from the independent verifier,
 * not from the submitted task record. Never reread mutable checkbox progress
 * as part of the frozen inventory. */
export function taskMembership(base: Coverage, head: Coverage, activePath: string) {
  const snapshot: Coverage = JSON.parse(JSON.stringify(head));
  const identity = hash([hash(base), hash(snapshot)]);
  const entries = snapshot.files.filter((row) => row.path === activePath);
  const task = entries[0];
  return (inventory: string, path: string, digest: string) =>
    inventory === identity &&
    path === activePath &&
    entries.length === 1 &&
    task.kind === 'excluded' &&
    task.publish === false &&
    task.digest === digest;
}

/** Preparation only: this receipt has no PR, provider grant or release authority.
 * Read the synthetic publisher index, never a developer's working tree. */
export async function verifyPublication(
  root: string,
  base: Signed,
  head: Signed,
  authority: Authority & Omit<Candidate, 'pr'>,
) {
  const pin = { ...authority };
  const id = preflightId(pin);
  const { inventory, projection, changed, manifest } = compareInventory(base, head, pin);
  assert.equal(inventory, pin.inventory);
  assert.equal(projection, pin.projection);
  const { verifyExport } = await import('./export.ts');
  assert.equal(
    await verifyExport(root, { base: pin.base, head: pin.head, tree: pin.tree, files: manifest }),
    true,
  );
  return { id, changed };
}

/** Protected classification adapter. Settings describe how to assess each use;
 * only independently signed snapshots can select the work or its revisions. */
export function classifyReview(
  candidate: Candidate,
  base: Signed,
  head: Signed,
  publicKey: KeyObject,
  now: number,
  settings: (id: string) => {
    model: string;
    settings: string;
    renderer: string;
    tools: string;
    cases: string;
    rubric: string;
    scoring: string;
    repetitions: number;
  },
) {
  const pin = structuredClone(candidate);
  const result = compareInventory(base, head, { ...pin, publicKey, now });
  assert.equal(result.inventory, pin.inventory);
  assert.equal(result.projection, pin.projection);
  return {
    candidateId: candidateId(pin),
    expires: result.expires,
    complete: true,
    changed: result.changed,
    uses: result.uses.filter((u) => u.control !== u.edit).map((u) => ({ ...settings(u.id), ...u })),
  };
}

/** Derive routine slots from BOTH signed inventories. Only a single, unshared
 * runtime Markdown part per use may vary. Any other change needs review.
 * The policy pins the scope (including ordered parts and immutable context),
 * not a label or path proposed by the candidate. */
export function runtimeWording(
  candidate: Candidate,
  base: Signed,
  head: Signed,
  publicKey: KeyObject,
  now: number,
) {
  const pin = structuredClone(candidate);
  const result = compareInventory(base, head, { ...pin, publicKey, now });
  assert.equal(result.inventory, pin.inventory);
  assert.equal(result.projection, pin.projection);
  const before = base.coverage,
    after = head.coverage;
  assert.deepEqual(before.uses, after.uses);
  assert.equal(before.files.length, after.files.length);
  const prior = new Map(before.files.map((row) => [row.path, row]));
  const modified = new Set<string>();
  for (const row of after.files) {
    const old = prior.get(row.path);
    assert.ok(old);
    assert.deepEqual({ ...row, digest: old.digest }, old);
    if (row.digest === old.digest) continue;
    assert.ok(
      row.kind === 'instruction' && row.mode === '100644' && /^agent\/.+\.md$/i.test(row.path),
    );
    modified.add(row.path);
  }
  const slots = result.changed.map((use) => {
    const entry = before.uses.find((u) => u.id === use);
    assert.ok(entry);
    const parts = entry.parts.filter((p) => modified.has(p.path));
    assert.equal(parts.length, 1);
    const slot = parts[0];
    assert.deepEqual(slot, { path: slot.path });
    assert.equal(before.uses.filter((u) => u.parts.some((p) => p.path === slot.path)).length, 1);
    const scope = hash([
      'runtime-wording-v1',
      entry,
      entry.parts.map((p) => (p === slot ? null : prior.get(p.path)?.digest)),
    ]);
    const rollback = prior.get(slot.path)?.digest,
      revision = after.files.find((f) => f.path === slot.path)?.digest;
    assert.ok(rollback && revision && rollback !== revision);
    return { kind: 'runtime-wording' as const, use, scope, rollback, revision };
  });
  assert.ok(slots.length && slots.length === modified.size);
  return slots;
}
