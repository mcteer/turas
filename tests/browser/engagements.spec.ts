import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { Page } from 'playwright-core';

export async function engagements(page: Page) {
  // The earlier service-only package has no delivery procedures. Once the
  // group lands, compare the released answer across four navigation contexts.
  const routing = existsSync('agent/skills/execution-explanation/SKILL.md');
  let firstBrief: string | undefined;
  async function checkBrief(home = false) {
    if (!routing) return;
    if (!home) await page.getByRole('button', { name: 'Open Turi' }).click();
    const editor = page.getByRole('textbox', { name: 'Message Turi' });
    await editor.fill('What changed for Alder Release readiness?');
    await editor.press('Enter');
    const reply = page.getByRole('log').getByText(/45% complete/);
    const text = await reply.innerText();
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
  await editor.fill(
    'Submit report for Alder / Release readiness: At Risk | workaround | Drill pending | Orders remain on hold | Verify rollback',
  );
  await editor.press('Enter');
  await page
    .getByRole('log')
    .getByText(/Submit for review.*Drill pending/)
    .waitFor();
  await page.getByRole('button', { name: 'Confirm change' }).click();
  await page.getByText('Report submitted for review.', { exact: true }).waitFor();
  await editor.fill('Approve report for Alder / Release readiness: Looks good');
  await editor.press('Enter');
  await page
    .getByRole('log')
    .getByText(/No change prepared/)
    .waitFor();
  assert.equal(await page.getByRole('button', { name: 'Confirm change' }).count(), 0);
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
  await first.press('Enter');
  await page.getByText(/Pending review ·/).click();
  await page.getByText('Drill pending', { exact: true }).waitFor();
  await page.getByText('Verify fallback independently', { exact: true }).waitFor();
  assert.equal(await page.getByText('Cancelled drill', { exact: true }).count(), 0);
  await page.getByText('45%', { exact: true }).waitFor();
  await page.getByText(/^2 of 5/).waitFor();
  await page.getByText('Outcome and recovery evidence').click();
  await page.getByText('60 → 15 minutes', { exact: true }).waitFor();
  await page.getByText('Independent recovery unverified', { exact: true }).waitFor();
  await page.getByText('Outcome and recovery evidence').click();
  await page.getByText(/480 min logged .*480 min committed/).waitFor();
  await checkBrief();
  const log = page.getByRole('button', { name: 'Log Activity' });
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
  await page.getByRole('button', { name: 'Save Activity' }).click();
  await page.getByText('Activity saved.', { exact: true }).waitFor();
  await page.getByText(/500 min lifetime/).waitFor();
  await page.getByText(/480 min logged .*480 min committed/).waitFor();
  await page.getByRole('button', { name: 'Add Note' }).click();
  await page.getByLabel('Note', { exact: true }).fill('Customer verification pending');
  await page.getByRole('button', { name: 'Save Note' }).click();
  await page.getByText('Note saved.', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('Customer verification pending', { exact: true }).waitFor();
  assert.equal(await page.getByText('Rehearse the rollback', { exact: true }).count(), 1);
  await page.getByRole('link', { name: 'Open Customer Profile' }).click();
  await page.getByRole('link', { name: 'Supplier onboarding', exact: true }).click();
  await page.getByText('Post-transfer reviews', { exact: true }).click();
  await page.getByText('No review dates scheduled.', { exact: true }).waitFor();
  await page.getByText('Coverage commitments', { exact: true }).click();
  await page.getByText('Verify the manual fallback', { exact: true }).waitFor();
  assert.equal(await page.getByText('Confirm the next recovery drill', { exact: true }).count(), 0);
  await page.getByRole('link', { name: 'Open Customer Profile' }).click();
  await page.getByRole('link', { name: 'Supplier onboarding', exact: true }).waitFor();
  await checkBrief();
  await page.getByRole('link', { name: 'Release readiness', exact: true }).click();
  await page.getByText('Customer verification pending', { exact: true }).waitFor();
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
}
