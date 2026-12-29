import assert from 'node:assert/strict';
import test from 'node:test';
import { webkit } from 'playwright';
import { previewOrigin, productionOrigin, testPreview } from '../../scripts/baseline/ci-webkit.ts';

const host = 'turas-a1b2c3d4e-turas-6e414af3.vercel.app';
const root = (value: unknown) => JSON.stringify({ '//': value });
const urls = root(host);
const targets = root('preview');

test('maps the sole Turbo root deployment hostname to its HTTPS origin', () => {
  assert.equal(previewOrigin(urls, targets), `https://${host}`);
  assert.equal(productionOrigin(urls, root('production')), `https://${host}`);
  assert.throws(() => productionOrigin(urls, targets));
  assert.throws(() =>
    productionOrigin(root('other-a1b2c3d4e-turas-6e414af3.vercel.app'), root('production')),
  );
});

test('requires unambiguous root maps and the exact preview target', () => {
  for (const value of ['', '{', 'null', '{}', '[]', root(null), root(['preview'])]) {
    assert.throws(() => previewOrigin(value, targets));
    assert.throws(() => previewOrigin(urls, value));
  }
  for (const value of ['production', 'Preview', 'preview ', 'staging']) {
    assert.throws(() => previewOrigin(urls, root(value)));
  }
  for (const key of ['turas', 'web', '//']) {
    assert.throws(() => previewOrigin(`{"${key}":"other","//":"${host}"}`, targets));
    assert.throws(() => previewOrigin(urls, `{"${key}":"production","//":"preview"}`));
  }
});

test('rejects aliases, malformed DNS labels and URL components before launch', async (t) => {
  const launch = t.mock.method(webkit, 'launch', () => assert.fail('unexpected launch'));
  for (const value of [
    'localhost',
    'turas.vercel.app',
    'turas-git-abcdef123-team.vercel.app',
    'turas-abcdef12-team.vercel.app',
    'other-a1b2c3d4e-turas-6e414af3.vercel.app',
    'turas-a1b2c3d4e-other-team.vercel.app',
    `nested.${host}`,
    `-${host}`,
    `${'a'.repeat(64)}-${host}`,
    `${host}.example.org`,
    `https://${host}`,
    `user@${host}`,
    `${host}:443`,
    `${host}/`,
    `${host}?x`,
    `${host}#x`,
    `${host}\n`,
  ]) {
    assert.throws(() => previewOrigin(root(value), targets));
    await assert.rejects(testPreview(`https://${value}`));
  }
  await assert.rejects(testPreview(`http://${host}`));
  assert.equal(launch.mock.callCount(), 0);
});

test('uses headless WebKit and propagates failure without retrying or falling back', async (t) => {
  const launch = t.mock.method(webkit, 'launch', () => {
    throw Error('WebKit unavailable');
  });
  await assert.rejects(testPreview(previewOrigin(urls, targets)), /WebKit unavailable/);
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(launch.mock.calls[0].arguments[0]?.headless, true);
  launch.mock.restore();
  let options: unknown;
  const browser = {
    async newContext(value: unknown) {
      options = value;
      throw Error('context unavailable');
    },
    async close() {},
  };
  t.mock.method(webkit, 'launch', async () => browser);
  const stages: string[] = [];
  await assert.rejects(
    testPreview(previewOrigin(urls, targets), (stage) => stages.push(stage)),
    /context unavailable/,
  );
  assert.deepEqual(stages, ['launch', 'context']);
  assert.deepEqual(options, {
    serviceWorkers: 'block',
    ignoreHTTPSErrors: false,
  });
});
