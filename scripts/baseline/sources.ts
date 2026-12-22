import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
export type Source = {
  id: string;
  kind: string;
  path: string;
  subject: string;
  owner: string;
  mirrorOf?: string;
};
export type RecordEntry = Source & { sha256: string; use: 'private'; date: string };
export function bytes(root: string, path: string) {
  let dir = root;
  for (const part of path.split('/')) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part) || !readdirSync(dir).includes(part))
      throw Error('invalid path');
    dir = join(dir, part);
    if (lstatSync(dir).isSymbolicLink()) throw Error('link');
  }
  if (!/\.(md|html|mjs|pdf)$/.test(path) || !lstatSync(dir).isFile()) throw Error('not source');
  return readFileSync(dir);
}
export function inspect(root: string, list: Source[], owners: Record<string, string>) {
  const records: RecordEntry[] = [];
  const issues: string[] = [];
  const paths = new Set<string>();
  const ids = new Map<string, string>();
  for (const item of list) {
    try {
      if (
        !item.id ||
        !item.owner ||
        !item.subject ||
        !item.kind ||
        ids.has(item.id) ||
        paths.has(item.path)
      )
        throw Error('identity');
      const content = bytes(root, item.path);
      if (item.kind === 'skill') {
        const name = /^---\r?\nname: ([a-z0-9-]+)\r?\n/.exec(content.toString())?.[1];
        if (!name || name !== item.id || owners[name] !== item.owner)
          throw Error('skill authority');
      }
      const sha256 = createHash('sha256').update(content).digest('hex');
      paths.add(item.path);
      ids.set(item.id, sha256);
      records.push({
        ...item,
        sha256,
        use: 'private',
        date: new Date().toISOString().slice(0, 10),
      });
    } catch {
      issues.push(`${item.id}: ${item.subject} missing or invalid; ${item.owner}`);
    }
  }
  for (const r of records)
    if (r.mirrorOf && ids.get(r.mirrorOf) !== r.sha256)
      issues.push(`${r.id}: ${r.subject} differs from ${r.mirrorOf}; ${r.owner}`);
  return { records, issues };
}
