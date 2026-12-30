import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUnits, reconstruct, type Unit } from '../../src/server/knowledge-parser.ts';

const base: Unit = {
  id: 'a',
  path: ['Operations'],
  kind: 'text',
  text: 'Cafe\u0301',
  warning: 'Do not bypass approval.',
};
const points = (s: string) => Array.from(s).length;
test('normalized duplicate passages retain every original range and warning', () => {
  const units = [base, { ...base, id: 'b', text: 'Café' }];
  const result = parseUnits(units, points);
  assert.deepEqual(result, parseUnits(units, points));
  assert.equal(result.length, 1);
  assert.equal(result[0].text, 'Café');
  assert.deepEqual(
    result[0].locations.map((x) => [x.unit, x.start, x.end, x.warning]),
    [
      ['a', 0, 5, base.warning],
      ['b', 0, 4, base.warning],
    ],
  );
  for (const loc of result[0].locations) assert.equal(reconstruct(units, loc), 'Café');
  assert.throws(() => reconstruct(units, { ...result[0].locations[0], end: 4 }));
});
test('both limits hold without splitting joined emoji, omitting code or losing headers', () => {
  for (const size of [511, 512, 513, 1999, 2000, 2001]) {
    const text = 'a'.repeat(size);
    assert.equal(
      parseUnits([{ ...base, text }], points).flatMap((p) => p.locations).length,
      Math.ceil(size / 512),
    );
    assert.equal(parseUnits([{ ...base, text }], () => 1).length, Math.ceil(size / 2000));
  }
  for (const kind of ['table', 'code'] as const) {
    const unit = {
      ...base,
      kind,
      header: 'Field | Value',
      text: 'x'.repeat(510) + '\n👩🏽‍💻'.repeat(5),
    };
    const parts = parseUnits([unit], points);
    assert.ok(parts.length > 1);
    for (const p of parts) {
      assert.ok(points(p.text) <= 512);
      for (const l of p.locations) {
        assert.equal(l.header, unit.header);
        assert.equal(reconstruct([unit], l), p.text);
      }
    }
  }
  assert.throws(() => parseUnits([{ ...base, text: 'x' + '\u0301'.repeat(600) }], points));
  assert.deepEqual(parseUnits([{ ...base, text: '   ' }], points), []);
});
