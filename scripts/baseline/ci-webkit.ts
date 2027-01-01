import { assertHomePage } from '../../tests/browser/smoke.spec.ts';
import { inspectAsset } from './security.ts';

// The dependency is //#deployment. Accept one literal Turbo root entry only;
// JSON.parse alone would quietly discard a duplicate (even a production target).
function rootValue(map: string): string {
  const value =
    /^[ \t\r\n]*\{[ \t\r\n]*"\/\/"[ \t\r\n]*:[ \t\r\n]*"([a-z0-9.-]+)"[ \t\r\n]*\}[ \t\r\n]*$/.exec(
      map,
    )?.[1];
  if (!value) throw Error('invalid root deployment map');
  return value;
}

// This project and scope are fixed for Turas. The native deployment dependency
// supplies the exact URL; reject another project's Preview-shaped hostname.
function checkOrigin(origin: string) {
  const matched = /^https:\/\/turas-[a-z0-9]{9}-turas-6e414af3\.vercel\.app$/.exec(origin);
  if (!matched || matched[0] !== origin) throw Error('invalid deployment origin');
}

/** Parse the provider's VERCEL_DEPLOYMENT_URLS and VERCEL_DEPLOYMENT_TARGETS. */
export function previewOrigin(urls: string, targets: string): string {
  if (rootValue(targets) !== 'preview') throw Error('preview required');
  const origin = `https://${rootValue(urls)}`;
  checkOrigin(origin);
  return origin;
}

/** Validate the native Production dependency without launching a browser there. */
export function productionOrigin(urls: string, targets: string): string {
  if (rootValue(targets) !== 'production') throw Error('production required');
  const origin = `https://${rootValue(urls)}`;
  checkOrigin(origin);
  return origin;
}

/** Use only the root Preview from the native deployment dependency. */
export async function testPreview(
  origin: string,
  report?: (stage: string) => void,
  identity?: string,
): Promise<void> {
  checkOrigin(origin);
  await assertHomePage(inspectAsset, origin, report, [], async () => {
    report?.('CI identity');
    if (!identity) throw Error('missing CI identity');
    const response = await fetch('https://oidc.vercel.com/~token', {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(6000),
      body: JSON.stringify({ token: identity, aud: origin }),
    });
    if (!response.ok) throw Error('CI exchange unavailable');
    const { token } = await response.json();
    if (typeof token !== 'string' || token === identity || token.length > 3600 || !token)
      throw Error('invalid CI exchange');
    return token;
  });
}
