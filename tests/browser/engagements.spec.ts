import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

export async function engagements(page: Page, step: (id: string) => void) {
  // Wait for this turn to render, even when two questions share report text.
  async function askReport(question: string) {
    const editor = page.getByRole('textbox', { name: 'Message Turi' });
    await editor.fill(question);
    await editor.press('Enter');
    await page.waitForFunction(
      (text) => document.querySelector('[role="log"] article:last-child p')?.textContent === text,
      question,
    );
    const answer = page.getByRole('log').getByRole('article').last().locator('p').last();
    assert.ok(await answer.isVisible());
    return answer.innerText();
  }
  let firstBrief: string | undefined;
  async function checkBrief(home = false) {
    if (!home) await page.getByRole('button', { name: 'Open Turi' }).click();
    step('subject');
    const text = await askReport('What changed for Alder Release readiness?');
    assert.match(text, /45% complete/);
    assert.match(text, /Reviewed 2026-12-21/);
    assert.match(text, /2 completed, 3 remaining/);
    assert.match(text, /45% complete under the weighted rule/);
    assert.match(text, /480 min logged against 480 min committed/);
    assert.match(text, /Forecast unconfirmed/);
    assert.match(text, /Accepted baseline .* revision .* observed/);
    assert.match(text, /60 → 15 minutes/);
    assert.match(
      text,
      /Manual fallback, reconciliation and restoration.*Independent recovery unverified/,
    );
    assert.match(text, /Orders remain on hold/);
    assert.match(text, /Rin will schedule/);
    assert.match(text, /sponsor decides.*23 December 2026/);
    assert.doesNotMatch(
      text,
      /Customer verification pending|Private verification|Supplier onboarding/,
    );
    if (home) firstBrief = text;
    else {
      assert.equal(text, firstBrief);
      await page.getByRole('button', { name: 'Close Turi' }).click();
    }
  }
  await checkBrief(true);
  // The reviewer reopens the other author's submission in a fresh chat.
  // Coverage changes only after that decision has been acknowledged.
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  for (const [question, expected] of [
    [
      'Who owns recovery for Alder Release readiness?',
      /workaround does not establish a lasting fix/,
    ],
    [
      'What are the incident roles for Alder Release readiness?',
      /Support leads the Vercel response.*No escalation was sent/,
    ],
  ] as const) {
    const answer = await askReport(question);
    assert.match(answer, expected);
    assert.match(answer, /Orders remain on hold/);
    assert.match(answer, /Rin will schedule/);
    assert.doesNotMatch(answer, /Private verification|Supplier onboarding/);
  }
  step('del-approve');
  await editor.fill(
    'Approve report for Alder / Supplier onboarding: Maintain the workaround pending verification',
  );
  await editor.press('Enter');
  const approval = page.getByRole('log').getByText(/approve.*Fallback remains available/);
  assert.match(
    await approval.innerText(),
    /Audience: authorized delivery team.*Accepted baseline.*revision.*observed/,
  );
  await page.getByRole('button', { name: 'Confirm change' }).click();
  await page.getByText('Report approved.', { exact: true }).waitFor();
  const day = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  step('del-contact');
  const reassignment =
    'Change coverage for Alder / Supplier onboarding: Ari | ' +
    day +
    ' | Verify the manual fallback';
  for (const action of ['Cancel change', 'Confirm change']) {
    await editor.fill(reassignment);
    await editor.press('Enter');
    const proposed = page.getByRole('log').getByText(/Replace current coverage with Ari/);
    assert.ok((await proposed.innerText()).includes(day + ' · Verify the manual fallback'));
    await page.getByRole('button', { name: action }).click();
    await page
      .getByText(action === 'Cancel change' ? 'Change cancelled.' : 'Coverage updated.', {
        exact: true,
      })
      .waitFor();
  }
  await editor.fill(reassignment);
  await editor.press('Enter');
  await page
    .getByRole('log')
    .getByText(/No change prepared/)
    .waitFor();
  assert.equal(await page.getByRole('button', { name: 'Confirm change' }).count(), 0);
  step('del-list');
  await page.goto('http://127.0.0.1:3000/customer-profiles');
  await page.getByRole('heading', { name: 'Customer Profiles', exact: true }).waitFor();
  await checkBrief();
  const sidebar = page.getByRole('button', { name: 'Current Engagements', exact: true });
  await sidebar.click();
  await page
    .locator('.sideGroup button[aria-current=page]')
    .filter({ hasText: 'Current Engagements' })
    .waitFor();
  await page.getByRole('link', { name: /Alder.*Supplier/ }).waitFor();
  await checkBrief();
  const search = page.getByRole('searchbox', { name: 'Search Engagements' });
  await search.fill('no such engagement');
  await page.getByText('No Matching Engagements').waitFor();
  await page.getByRole('button', { name: 'Clear Filters' }).click();
  const first = page.getByRole('link', { name: /Alder.*Release/ });
  await search.fill('release');
  await page.getByLabel('Delivery Team').selectOption('FDE');
  await page.getByRole('button', { name: /Blocked 1|Blocked1/ }).click();
  step('del-detail');
  await first.press('Enter');
  await page.getByText(/Pending review ·/).click();
  await page.getByText('Drill pending', { exact: true }).waitFor();
  await page.getByText('Verify fallback independently', { exact: true }).waitFor();
  assert.equal(await page.getByText('Cancelled drill', { exact: true }).count(), 0);
  await page.getByText('45%', { exact: true }).waitFor();
  await page.getByText('2 completed · 3 open', { exact: true }).waitFor();
  await page.getByText('Outcome and recovery evidence').click();
  await page.getByText('60 → 15 minutes', { exact: true }).waitFor();
  await page.getByText('Independent recovery unverified', { exact: true }).waitFor();
  await page.getByText('Verify independent recovery before transferring responsibility.').waitFor();
  const reassess = page.getByRole('link', { name: 'Review workload maturity' });
  assert.equal(
    new URL(await reassess.evaluate((link) => (link as HTMLAnchorElement).href)).searchParams.get(
      'tab',
    ),
    'Maturity',
  );
  assert.equal(await page.getByRole('button', { name: 'Review transfer in Turi' }).count(), 0);
  await page.getByText('Outcome and recovery evidence').click();
  await page.getByText(/480 min logged .*480 min committed/).waitFor();
  await checkBrief();
  const log = page.getByRole('button', { name: 'Log Activity' });
  step('del-activity');
  await log.click();
  await page.getByLabel('Work performed').fill('cancel this');
  await page.keyboard.press('Escape');
  await log.and(page.locator(':focus')).waitFor();
  await log.click();
  assert.equal(await page.getByLabel('Work performed').inputValue(), '');
  for (const name of ['Hours', 'Minutes', 'Work date']) {
    assert.ok(
      await page
        .getByLabel(name)
        .evaluate(
          (input) =>
            getComputedStyle(input).opacity === '1' && input.getBoundingClientRect().width > 45,
        ),
    );
  }
  const date = await page.getByLabel('Work date').boundingBox();
  const duration = await page.getByText('Time Spent', { exact: true }).boundingBox();
  assert.ok(
    date && duration && (date.x + date.width <= duration.x || date.y + date.height <= duration.y),
  );
  await page.getByLabel('Minutes').fill('20');
  await page.getByLabel('Work performed').fill('Rehearse the rollback');
  // Preserve a reviewed scheduling correction as information only. A
  // target exception cannot reserve a person or change hard availability.
  const correction =
    'Corrected start 2026-12-22 09:00 UTC. 36 h demand against 34 h available. 2 h short despite the 32 h target exception. No booking.';
  await page.locator('textarea[name="diagnosis"]').fill('Rollback failed during verification.');
  await page
    .locator('textarea[name="solution"]')
    .fill('Manual workaround. Upstream fix unverified.');
  await page.locator('textarea[name="result"]').fill(correction);
  // Lose only the acknowledgement after the real service commits. The
  // retry must reconcile the identical intent, including its original key.
  let sent: unknown;
  let committed = false;
  await page.route(
    '**/view',
    async (route) => {
      const body = route.request().postDataJSON();
      const response = await route.fetch();
      sent = body;
      committed =
        response.ok() &&
        body.action === 'saveEntry' &&
        (await response.json()).receipt === body.entry.key;
      await route.abort();
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Save Activity' }).click();
  await page.getByText(/Save unconfirmed/).waitFor();
  await page.getByRole('button', { name: 'Reload', exact: true }).waitFor();
  assert.ok(committed);
  assert.ok(await page.getByLabel('Work performed').isDisabled());
  assert.equal(await page.getByText('Activity saved.', { exact: true }).count(), 0);
  const [retry] = await Promise.all([
    page.waitForRequest('**/view'),
    page.getByRole('button', { name: 'Check save' }).press('Enter'),
  ]);
  assert.deepEqual(retry.postDataJSON(), sent);
  await page.getByText('Activity saved.', { exact: true }).waitFor();
  await page.getByText(/500 min lifetime/).waitFor();
  await page.getByText(/480 min logged .*480 min committed/).waitFor();
  step('del-note');
  await page.getByRole('button', { name: 'Add Note' }).click();
  const note = 'Customer verification pending <strong data-probe>private</strong>';
  await page.getByLabel('Note', { exact: true }).fill(note);
  await page.getByRole('button', { name: 'Save Note' }).click();
  await page.getByText('Note saved.', { exact: true }).waitFor();
  await page.reload();
  await page.getByText(note, { exact: true }).waitFor();
  assert.equal(await page.locator('[data-probe]').count(), 0);
  assert.equal(await page.getByText('Rehearse the rollback', { exact: true }).count(), 1);
  const latest = page.locator('details[open]').filter({
    has: page.getByText('Rehearse the rollback', { exact: true }),
  });
  await latest
    .getByText('Solution · Manual workaround. Upstream fix unverified.', { exact: true })
    .waitFor();
  await latest.getByText('Result · ' + correction, { exact: true }).waitFor();
  step('del-profile');
  await page.getByRole('link', { name: 'Open Customer Profile' }).click();
  await page.getByRole('link', { name: 'Supplier onboarding', exact: true }).click();
  await page.getByText('Post-transfer reviews', { exact: true }).click();
  await page.getByText('No review dates scheduled.', { exact: true }).waitFor();
  assert.doesNotMatch(
    await page.locator('#portfolio').innerText(),
    /Customer verification pending|Rehearse the rollback/,
  );
  await page.getByText('Coverage commitments', { exact: true }).click();
  await page.getByText('Verify the manual fallback', { exact: true }).waitFor();
  assert.equal(await page.getByText('Confirm the next recovery drill', { exact: true }).count(), 0);
  await page.getByRole('link', { name: 'Open Customer Profile' }).click();
  await page.getByRole('link', { name: 'Supplier onboarding', exact: true }).waitFor();
  await checkBrief();
  await page.getByRole('link', { name: 'Release readiness', exact: true }).click();
  await page.getByText(note, { exact: true }).waitFor();
  assert.equal(await page.locator('[data-probe]').count(), 0);
  step('del-return');
  await page.getByRole('link', { name: 'Current Engagements', exact: true }).click();
  await first.waitFor();
  assert.equal(await search.inputValue(), 'release');
  assert.equal(await page.getByLabel('Delivery Team').inputValue(), 'FDE');
  await page.locator('.ceCustomer:focus').waitFor();
  const viewport = page.viewportSize();
  assert.ok(viewport);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const sort = page.getByLabel('Sort engagements');
    await sort.selectOption('0:1');
    assert.equal(await page.locator('.ceTable th').first().getAttribute('aria-sort'), 'ascending');
    await page
      .locator('.ceCompactOrder')
      .getByText(/^As of /)
      .waitFor();
    const bubble = await page.getByRole('button', { name: 'Open Turi' }).boundingBox();
    const content = await page.locator('#portfolio').boundingBox();
    assert.ok(bubble && content && bubble.y + bubble.height <= content.y);
  } finally {
    await page.setViewportSize(viewport);
  }

  // Simulate the access-loss response after opening a fresh draft.
  // The SQL fixture independently exercises actual assignment revocation.
  step('del-denied');
  await first.click();
  await page.getByRole('button', { name: 'Add Note' }).click();
  await page.getByLabel('Note', { exact: true }).fill('Stale draft');
  await page.route(
    '**/view',
    async (route) => {
      assert.equal(route.request().postDataJSON().action, 'saveEntry');
      await route.fulfill({ json: { status: 'conflict' } });
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Save Note' }).press('Enter');
  await page.getByText(/The engagement changed/).waitFor();
  assert.ok(await page.getByRole('button', { name: 'Add Note' }).isDisabled());
  assert.ok(await page.getByRole('button', { name: 'Log Activity' }).isDisabled());
  const reload = page.getByRole('button', { name: 'Reload engagement' });
  await page.locator('#portfolio button:focus').filter({ hasText: 'Reload engagement' }).waitFor();
  await reload.press('Enter');
  await page.getByRole('button', { name: 'Add Note' }).click();
  await page.getByLabel('Note', { exact: true }).fill('Do not persist');
  let denied = false;
  await page.route(
    '**/view',
    async (route) => {
      denied = route.request().postDataJSON().action === 'saveEntry';
      await route.fulfill({ json: { status: 'unavailable' } });
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Save Note' }).click();
  await page.getByText('Current Engagements unavailable.', { exact: true }).waitFor();
  assert.ok(denied);
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /Customer verification pending|Do not persist|Note saved|Rehearse the rollback/,
  );
}

// Commit before the independent maturity review. Reopen the resulting
// reports from a fresh page after the review.
export async function deliveryChanges(page: Page, step: (id: string) => void) {
  step('del-chat');
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  await editor.fill('Log 20 minutes on Alder / Release readiness: Cancelled drill');
  await editor.press('Enter');
  await page.getByRole('button', { name: 'Cancel change' }).click();
  await page.getByText('Change cancelled.', { exact: true }).waitFor();
  await editor.fill('Add a note to Alder / Release readiness: Verify fallback independently');
  await editor.press('Enter');
  await page
    .getByRole('log')
    .getByText(/Team note: Verify fallback independently/)
    .waitFor();
  await page.getByRole('button', { name: 'Confirm change' }).press('Enter');
  await page.getByText('Note saved.', { exact: true }).waitFor();
  step('del-report');
  await editor.fill(
    'Submit report for Alder / Release readiness: At Risk | workaround | Drill pending | Orders remain on hold | Verify rollback',
  );
  await editor.press('Enter');
  await page
    .getByRole('log')
    .getByText(/Submit for review.*Drill pending/)
    .waitFor();
  step('del-confirm');
  await page.getByRole('button', { name: 'Confirm change' }).press('Enter');
  step('del-submitted');
  await page.getByText('Report submitted for review.', { exact: true }).waitFor();
  step('del-self-review');
  await editor.fill('Approve report for Alder / Release readiness: Looks good');
  await editor.press('Enter');
  await page
    .getByRole('log')
    .getByText(/No change prepared/)
    .waitFor();
  assert.equal(await page.getByRole('button', { name: 'Confirm change' }).count(), 0);
}
