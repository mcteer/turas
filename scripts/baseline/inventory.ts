import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { report } from './command.ts';
import { bytes, inspect, type RecordEntry } from './sources.ts';
export function inventory(result: ReturnType<typeof inspect>, approved?: RecordEntry[]) {
  const issues = [...result.issues];
  if (approved) {
    const current = new Map(result.records.map((r) => [r.id, r]));
    for (const r of approved) {
      const candidate = current.get(r.id);
      if (!candidate || !isDeepStrictEqual({ ...candidate, date: r.date }, r))
        issues.push(`${r.id}: stale ${r.subject}; ${r.owner}`);
      current.delete(r.id);
    }
    for (const r of current.values()) issues.push(`${r.id}: unreviewed; ${r.owner}`);
  }
  return { status: issues.length ? 'blocked' : approved ? 'matched' : 'candidate', issues };
}
export function collect(root: string) {
  const register = bytes(root, 'docs/baseline/sources.md').toString().split('\n');
  const list = register
    .filter((l) => l.startsWith('| '))
    .slice(2)
    .map((line) => {
      const [id, kind, path, owner, subject, mirrorOf] = line
        .split('|')
        .slice(1)
        .map((x) => x.trim());
      return { id, kind, path, owner, subject, ...(mirrorOf ? { mirrorOf } : {}) };
    });
  const owners: Record<string, string> = {};
  const guide = bytes(root, 'design-references/README.md').toString();
  for (const line of guide
    .split('### Skills and services')[1]
    .split('\n')
    .filter((l) => l.startsWith('| '))) {
    const [, role, skills] = line.split('|');
    for (const [, name] of skills.matchAll(/`([^`]+)`/g)) owners[name] = role.trim().split(' ·')[0];
  }
  const result = inspect(root, list, owners);
  const actual = bytes(root, 'design-references/checks/acceptance.md')
    .toString()
    .split('\n')
    .filter((l) => l.startsWith('| '))
    .slice(2)
    .map((l) => l.split('|')[1].trim());
  const expected = register.filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  if (actual.length !== 20 || new Set(actual).size !== 20 || !isDeepStrictEqual(actual, expected))
    result.issues.push('acceptance: owner must reconcile cases');
  const counts = { html: 15, print: 1, skill: 14, agent: 5, foundation: 4, assembler: 2 };
  for (const [kind, count] of Object.entries(counts))
    if (result.records.filter((r) => r.kind === kind).length !== count)
      result.issues.push(`${kind}: expected ${count}; maintainer`);
  if (list.find((r) => r.id === 'policy')?.path !== 'AGENTS.md')
    result.issues.push('maintainer: root policy required');
  return { ...result, cases: actual.map((name) => ({ name, source: 'acceptance' })) };
}
if (import.meta.main) {
  try {
    const result = collect('../reference');
    const target = '../evidence/inventory.json';
    const approved = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : undefined;
    if (
      approved &&
      (approved.version !== 1 ||
        !approved.reviewer ||
        !Array.isArray(approved.records) ||
        !isDeepStrictEqual(approved.cases, result.cases))
    )
      throw Error('invalid approval');
    const verdict = inventory(result, approved?.records);
    if (verdict.status === 'candidate')
      writeFileSync(
        '../evidence/candidate.json',
        JSON.stringify({ version: 1, ...result }, null, 2),
        { flag: 'wx', mode: 0o600 },
      );
    console.log(
      `Private sources: ${result.records.length}; ${result.cases.length} cases; ${verdict.status}`,
    );
    for (const issue of verdict.issues) console.log(issue);
    report(
      'BASE01',
      'inventory',
      verdict.status === 'matched' ? 0 : verdict.status === 'candidate' ? 2 : 1,
      'review the private register and exact candidate',
    );
  } catch {
    report(
      'BASE01',
      'inventory',
      2,
      'maintainer: check private reference mount, reviewer manifest and output availability',
    );
  }
}
