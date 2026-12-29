import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { report } from './command.ts';
import { sameFingerprint } from './evidence.ts';
import { collect, inventory } from './inventory.ts';
import { bytes } from './sources.ts';

export const root = '../reference';
export const vault = '../evidence/visual';
export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
export type Pair = {
  id: string;
  path: string;
  original: string;
  corrected: string;
  change: string;
};
export type Proposal = { version: 1; pairs: Pair[] };
export type Approval = {
  version: number;
  author: string;
  reviewer: string;
  date: string;
  digest: string;
};

/** Keep the original bytes, including comments, data dictionaries and unrelated headings. */
export function correct(file: string, html: string) {
  const crumb =
    '<div class="spCrumb"><span>Delivery</span><span>/</span><a href="#staff-profiles">Staff Profiles</a>';
  const fix = [
    'context-management.html',
    'staff-profile-details.html',
    'user-access.html',
  ].includes(file);
  assert.equal(html.split(crumb).length, fix ? 2 : 1);
  let result = html
    .replace(crumb, crumb.replace('Delivery', 'Administration'))
    .replace(
      /(data-chat="section:users"><svg[^\n]*?<\/svg>)Staff Profiles<\/button>/g,
      '$1Staffing</button>',
    );
  for (const surface of [
    '<title>Staff Profiles · Turas</title>',
    '<h1>Staff Profiles</h1>',
    '<div id="staff" role="main" aria-label="Staff Profiles">',
    '<a href="#staff-profiles">Staff Profiles</a>',
    `<a class="ceBack" href="\${base}">\${icon('back')}Staff Profiles</a>`,
    "document.title=(person?person.name+' · ':'')+'Staff Profiles · Turas';",
    "chatModal('Staff Profiles',",
    "</form>`,'Staff Profiles');",
    "</p></div>`,'Staff Profiles');",
  ]) {
    result = result.replaceAll(surface, surface.replace('Staff Profiles', 'Staffing'));
  }
  return result;
}

/** The private runner supplies reviewer-owned files. A file mode is not proof of identity. */
export function decision(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    assert.ok(
      stat.isFile() &&
        stat.nlink === 1 &&
        (stat.mode & 0o777) === 0o400 &&
        stat.size < 4_000_000 &&
        realpathSync(path) === resolve(path),
    );
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}
export function approve(value: unknown, review?: Approval) {
  assert.ok(
    review && review.version === 1 && sameFingerprint(review.digest, hash(JSON.stringify(value))),
  );
  validateReviewer(review);
}
export function validateReviewer(review: Omit<Approval, 'digest'>) {
  assert.equal(review.version, 1);
  assert.ok(
    [review.reviewer, review.author].every(
      (x) => typeof x === 'string' && /^[\w.-]{1,64}$/.test(x),
    ) && review.author !== review.reviewer,
  );
  assert.equal(new Date(review.date).toISOString().slice(0, 10), review.date);
  assert.ok(review.date <= new Date().toISOString().slice(0, 10));
}
export function privateDirectory(path: string) {
  const stat = lstatSync(path);
  assert.ok(
    stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o077) &&
      realpathSync(path) === resolve(path),
  );
}
export function inputs() {
  privateDirectory('../evidence');
  privateDirectory(vault);
  privateDirectory(root);
  const approved = decision('../evidence/inventory.json');
  const result = collect(root);
  assert.ok(approved.version === 1 && approved.reviewer && Array.isArray(approved.records));
  assert.deepEqual(approved.cases, result.cases);
  assert.equal(inventory(result, approved.records).status, 'matched');
  const original = new Map<string, string>();
  const corrected = new Map<string, string>();
  const proposal: Proposal = { version: 1, pairs: [] };
  for (const record of result.records.filter((r) => r.kind === 'html')) {
    const file = basename(record.path);
    assert.ok(
      record.path === `design-references/visual-mocks/${file}` && /^[a-z0-9-]+\.html$/.test(file),
    );
    const text = bytes(root, record.path).toString();
    assert.equal(hash(text), record.sha256);
    const updated = correct(file, text);
    original.set(file, text);
    corrected.set(file, updated);
    proposal.pairs.push({
      id: record.id,
      path: record.path,
      original: record.sha256,
      corrected: hash(updated),
      change:
        text === updated
          ? 'unchanged'
          : text.includes('class="spCrumb"><span>Delivery')
            ? 'Staffing labels and Administration breadcrumb'
            : 'Staffing labels',
    });
  }
  assert.equal(original.size, 15);
  return { original, corrected, proposal, records: result.records };
}

/** Explicit proposal only. Verification never creates, replaces or chooses a baseline. */
export function overlay(sources: ReturnType<typeof inputs>, prepare = false) {
  const dir = join(vault, 'overlay');
  if (prepare) {
    mkdirSync(dir, { mode: 0o700 });
    for (const [name, html] of sources.corrected)
      writeFileSync(join(dir, name), html, { flag: 'wx', mode: 0o400 });
    writeFileSync(join(vault, 'proposal.json'), JSON.stringify(sources.proposal), {
      flag: 'wx',
      mode: 0o400,
    });
  }
  privateDirectory(dir);
  assert.deepEqual(readdirSync(dir).sort(), [...sources.corrected.keys()].sort());
  for (const [name, expected] of sources.corrected)
    assert.ok(bytes(dir, name).equals(Buffer.from(expected)));
  assert.deepEqual(decision(join(vault, 'proposal.json')), sources.proposal);
  if (!prepare) {
    const review = decision(join(vault, 'corrections.json'));
    approve(sources.proposal, review);
    return review;
  }
}
if (import.meta.main) {
  try {
    assert.equal(process.argv.length, 2);
    overlay(inputs(), true);
    report('BASE03', 'corrections', 2, 'independent review required before capture');
  } catch {
    report(
      'BASE03',
      'corrections',
      2,
      'maintainer: check private inputs and exclusive proposal directory',
    );
  }
}
