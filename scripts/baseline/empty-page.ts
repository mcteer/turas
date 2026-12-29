import assert from 'node:assert/strict';
import { type Page, selectors } from 'playwright';

// Register once before creating pages. Keep this engine chained only to built-in
// CSS so Playwright runs it in the isolated world, unlike locator.evaluateAll.
let selectorReady: Promise<void> | undefined;
export function registerSmokeSelector() {
  selectorReady ??= selectors.register(
    'turasUnexpected',
    () => ({
      queryAll(element: Element, exception: string) {
        const root = element.getRootNode();
        const exempt =
          root instanceof ShadowRoot &&
          root.host.localName === 'next-route-announcer' &&
          element.matches(exception) &&
          getComputedStyle(element).clip === 'rect(0px, 0px, 0px, 0px)';
        return exempt ? [] : [element];
      },
      query(element: Element, exception: string) {
        return this.queryAll(element, exception)[0] ?? null;
      },
    }),
    { contentScript: true },
  );
  return selectorReady;
}

/** Only Next's clipped, empty announcement region may be visible outside main. */
export async function assertNoUnexpectedContent(page: Page) {
  const unexpected = page
    .locator('body *:visible:not(main, main *)')
    .locator('turasUnexpected=div#__next-route-announcer__[role="alert"]:empty');
  assert.equal(await unexpected.count(), 0);
}
