import { expect, test } from '@playwright/test';

/**
 * M11 performance budget (TESTING.md): a 100-job list renders in under 1 s, in the real app against the fake cluster
 * (100 jobs: src/fakeCluster.ts). Timed in the page from the click on Jobs to the frame that paints the 100th row.
 */
test('the 100-job list renders in under 1 s', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Add a connection' }).click();
  await page.getByRole('radio', { name: /Self-managed/ }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel(/^Name/).fill('payments-prod');
  await page.getByLabel(/^Environment/).selectOption('prod');
  await page.getByLabel(/JobManager REST URL/).fill('http://prod:8081');
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Open payments-prod' }).click();
  await expect(page.getByRole('table', { name: 'TaskManagers' })).toBeVisible();
  // Timed in the page (Playwright's expect polls at widening intervals, which would be measured instead): from the
  // click to the first frame painted with the 100th row in it.
  const ms = await page.evaluate(
    () =>
      new Promise<number>((done) => {
        const jobs = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Jobs')!;
        const has = () =>
          [...document.querySelectorAll('button')].some((b) => b.textContent === 'settlement-batch-99');
        const start = performance.now();
        const obs = new MutationObserver(() => {
          if (!has()) return;
          obs.disconnect();
          requestAnimationFrame(() => done(performance.now() - start));
        });
        obs.observe(document.body, { childList: true, subtree: true });
        jobs.click();
      }),
  );
  test.info().annotations.push({ type: 'jobs', description: `100 jobs on screen in ${Math.round(ms)} ms` });
  await expect(page.getByRole('table').first().getByRole('row')).toHaveCount(101); // header + 100
  expect(ms).toBeLessThan(1000);
});
