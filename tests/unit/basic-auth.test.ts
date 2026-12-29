import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { allowed, provision } from '../../src/access.ts';

const pairs = ['Admin', 'User', 'Partner'].map((name) => ({ name, password: randomUUID() + ':ä' }));
const header = (name: string, password: string) =>
  'Basic ' + Buffer.from(name + ':' + password).toString('base64');
test('three distinct build accounts, exact password including colon and UTF-8', async () => {
  const config = await provision(pairs);
  for (const { name, password } of pairs) {
    assert.ok(!config.includes(name) && !config.includes(password));
    assert.ok(await allowed(header(name, password), config));
  }
  assert.ok(!(await allowed(header(pairs[0].name, pairs[1].password), config)));
  assert.ok(!(await allowed(header('other', pairs[1].password), config)));
});
test('missing, damaged, duplicate and incomplete account sets deny access', async () => {
  const valid = header(pairs[0].name, pairs[0].password);
  for (const value of [undefined, '', '{}', '[]', 'null', 'x'.repeat(2000)])
    assert.ok(!(await allowed(valid, value)));
  await assert.rejects(provision(pairs.slice(1)));
  await assert.rejects(provision([pairs[0], pairs[0], pairs[1]]));
  await assert.rejects(provision([...pairs.slice(1), { name: 'bad:name', password: 'x' }]));
});
test('strict single Basic credentials only', async () => {
  const config = await provision(pairs);
  const valid = header(pairs[0].name, pairs[0].password);
  for (const value of [
    null,
    '',
    'Basic !!!',
    valid + ', ' + valid,
    valid + '#',
    valid.replace('Basic', 'Bearer'),
    'Basic ' + 'A'.repeat(5000),
  ])
    assert.ok(!(await allowed(value, config)));
});
