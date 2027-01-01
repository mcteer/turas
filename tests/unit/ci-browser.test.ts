import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mainDeploymentResult, runPreview } from '../../scripts/baseline/ci-browser.ts';

const projection = 'a'.repeat(64);
const host = 'turas-123456789-turas-6e414af3.vercel.app';
const map = (value: string) => JSON.stringify({ '//': value });
function fixture() {
  const events: string[] = [];
  const inputs = {
    urls: map(host),
    targets: map('preview'),
    projection: () => projection,
    install: () => {
      events.push('install');
    },
    signedIn: async () => {
      events.push('signed-in');
    },
    launch: async (origin: string) => {
      events.push(origin);
    },
  };
  return { events, inputs };
}

test('native task installs then tests the exact Preview and returns only its bound result', async () => {
  const { events, inputs } = fixture();
  assert.equal(await runPreview(inputs), `TURAS_WEBKIT_V1 passed ${projection}`);
  assert.deepEqual(events, ['install', `https://${host}`, 'signed-in']);
  await assert.rejects(
    runPreview({
      ...inputs,
      signedIn: async () => {
        throw Error('authenticated journey');
      },
    }),
    /authenticated journey/,
  );
});
test('absent or ambiguous deployment maps fail before setup', async () => {
  const { events, inputs } = fixture();
  for (const urls of ['', '{}', map('localhost'), `{"//":"${host}","//":"${host}"}`])
    await assert.rejects(runPreview({ ...inputs, urls }));
  assert.deepEqual(events, []);
});
test('a Production target cannot start setup or WebKit', async () => {
  const { events, inputs } = fixture();
  await assert.rejects(runPreview({ ...inputs, targets: map('production') }));
  assert.deepEqual(events, []);
});
test('a verified main commit records Production as not applicable to Preview WebKit', () => {
  const { events, inputs } = fixture();
  assert.equal(
    mainDeploymentResult(inputs.urls, map('production'), projection),
    `TURAS_WEBKIT_V1 not-applicable-main ${projection}`,
  );
  assert.deepEqual(events, []);
  assert.throws(() => mainDeploymentResult(inputs.urls, inputs.targets, projection));
  assert.throws(() => mainDeploymentResult(inputs.urls, map('production'), ''));
});
test('failed setup never reaches the browser', async () => {
  const { events, inputs } = fixture();
  await assert.rejects(
    runPreview({
      ...inputs,
      install() {
        throw Error('setup');
      },
    }),
    /setup/,
  );
  assert.deepEqual(events, []);
});
test('a failed browser cannot publish a success', async () => {
  const { events, inputs } = fixture();
  await assert.rejects(
    runPreview({
      ...inputs,
      async launch() {
        throw Error('smoke');
      },
    }),
    /smoke/,
  );
  assert.deepEqual(events, ['install']);
});
test('missing or changed inputs cannot qualify the Preview', async () => {
  const { events, inputs } = fixture();
  await assert.rejects(runPreview({ ...inputs, projection: () => '' }));
  assert.deepEqual(events, []);
  await assert.rejects(
    runPreview({ ...inputs, projection: () => (events.length ? 'b'.repeat(64) : projection) }),
  );
});
