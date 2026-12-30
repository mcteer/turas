import assert from 'node:assert/strict';
import { readFileSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { chooseFloor, floors, type score } from './knowledge-quality.ts';

type Summary = ReturnType<typeof score>;
type Comparison = {
  candidate: string;
  operator: string;
  choices: number[];
  floor: number;
  results: Summary[];
};

/** The protected reviewer supplies the two independently retained record hashes.
 * No prompts, labels, raw vectors or private examples enter a pull request. */
export function qualifyComparison(
  dev: Comparison,
  final: Comparison,
  candidate: string,
  operator: string,
) {
  for (const report of [dev, final]) {
    assert.match(candidate, /^[a-f0-9]{40}$/);
    assert.match(operator, /^[a-f0-9]{40}$/);
    assert.equal(report.candidate, candidate);
    assert.equal(report.operator, operator);
    assert.equal(report.results.length, report.choices.length);
    for (const row of report.results) {
      assert.deepEqual(
        Object.keys(row).sort(),
        [
          'pass',
          'recall',
          'questions',
          'keys',
          'keyHits',
          'prohibited',
          'unsupported',
          'extra',
          'empty',
          'irrelevant',
          'keyOnly',
          'denied',
          'textOnly',
        ].sort(),
      );
      const { recall, pass, ...counts } = row;
      assert.ok(Object.values(counts).every((n) => Number.isSafeInteger(n) && n >= 0));
      assert.ok(
        row.denied > 0 &&
          row.textOnly > 0 &&
          row.keyOnly > 0 &&
          row.questions > 0 &&
          row.keys > 0 &&
          row.empty > 0 &&
          row.keyHits <= row.keys,
      );
      assert.ok(Number.isFinite(recall) && recall >= 0 && recall <= 1);
      assert.equal(
        pass,
        recall >= 0.9 &&
          row.keyHits === row.keys &&
          row.prohibited === 0 &&
          row.unsupported === 0 &&
          row.extra === 0,
      );
    }
  }
  assert.deepEqual(dev.choices, floors);
  const floor = chooseFloor(dev.results);
  assert.equal(dev.floor, floor);
  assert.deepEqual(final.choices, [floor]);
  assert.equal(final.floor, floor);
  assert.equal(final.results[0].pass, true);
  return floor;
}
if (import.meta.main) {
  const [root, candidate, operator, first, second] = process.argv.slice(2);
  assert.equal(process.argv.length, 7);
  assert.notEqual(first, second);
  const load = (name: string, hash: string) => {
    const file = join(root, name);
    const info = lstatSync(file);
    assert.ok(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 16384);
    const bytes = readFileSync(file);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
    return JSON.parse(bytes.toString('utf8'));
  };
  try {
    const floor = qualifyComparison(
      load('development-score.json', first),
      load('holdout-score.json', second),
      candidate,
      operator,
    );
    process.stdout.write(JSON.stringify({ version: 1, qualified: true, floor }) + '\n');
  } catch {
    process.exitCode = 1;
    process.stderr.write('Qualification rejected\n');
  }
}
