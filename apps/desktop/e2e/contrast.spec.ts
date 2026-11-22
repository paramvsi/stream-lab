import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * M11 (ruled 2026-11-22): the contrast pass jsdom can not do. The desktop screens in a real browser, against the fake
 * cluster (the dev server runs with VITE_FAKE_CLUSTER=1: playwright.desktop.config.ts), each checked by axe's
 * color-contrast rule (WCAG AA) at both viewports. The other axe rules run in jsdom (src/a11y.test.tsx).
 */
const contrast = async (page: Page, where: string) => {
  // Measure the settled colours: wait until every finite animation (fades, slides) has ended; looping ones
  // (spinners, skeleton pulses) never do. A colour mid-fade is lighter than its token.
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity))
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
  const r = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  const bad = r.violations.flatMap((v) =>
    v.nodes.map((n) => `${n.target.join(' ')}: ${n.any[0]?.message ?? v.help}`),
  );
  expect({ where, bad }).toEqual({ where, bad: [] });
};

test('desktop screens pass AA contrast (color-contrast) against a fake cluster', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/');
  await contrast(page, 'Welcome (D01)');
  await page.getByRole('button', { name: 'Add a connection' }).click();
  await contrast(page, 'Kind picker (C01)');
  await page.getByRole('radio', { name: /Self-managed/ }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await contrast(page, 'Connection form (D02)');
  await page.getByLabel(/^Name/).fill('payments-prod');
  await page.getByLabel(/^Environment/).selectOption('prod');
  await page.getByLabel(/JobManager REST URL/).fill('http://prod:8081');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Healthy')).toBeVisible();
  await contrast(page, 'Fleet (D04)');

  await page.getByRole('button', { name: 'Connections' }).click();
  await contrast(page, 'Connections (D03)');
  await page.getByRole('button', { name: 'Fleet' }).click();
  await page.getByRole('button', { name: 'Open payments-prod' }).click();
  await expect(page.getByRole('table', { name: 'TaskManagers' })).toBeVisible();
  await contrast(page, 'Cluster (D05)');

  await page.getByRole('button', { name: 'Jobs' }).click();
  await page.getByRole('button', { name: 'refund-matcher' }).click();
  await expect(page.getByText('backpressured 97%', { exact: true })).toBeVisible();
  await contrast(page, 'Job overview (D08)');
  await page.getByRole('button', { name: 'Explain backpressure' }).click();
  await expect(page.getByRole('dialog', { name: 'Backpressure' })).toBeVisible();
  await contrast(page, 'Explain this (D08f)');
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: /^Checkpoints/ }).click();
  await expect(page.getByRole('table', { name: 'Checkpoints' }).getByRole('row')).toHaveCount(3);
  await expect(page.getByText(/Checkpoint 2 failed after/).first()).toBeVisible(); // the JOB-CKPT-FAIL banner
  await contrast(page, 'Job overview · Checkpoints (D12)');
  await page.getByRole('tab', { name: /^Overview/ }).click();
  await page.getByRole('button', { name: 'Stop with savepoint' }).click();
  await expect(page.getByRole('dialog', { name: /with a savepoint\?/ })).toBeVisible();
  await contrast(page, 'Stop with savepoint (D15)');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Jobs' }).click();
  await page.getByRole('button', { name: 'Cluster' }).click();
  await page.getByRole('button', { name: 'Logs' }).click();
  await expect(page.getByRole('table', { name: 'Log lines' })).toBeVisible();
  await contrast(page, 'Logs (D18)');
  await page.keyboard.press('Meta+k');
  await expect(page.getByRole('option', { name: /^refund-matcher/ })).toBeVisible();
  await contrast(page, 'Command palette (G01)');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Meta+,');
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await contrast(page, 'Settings (D21)');
});
