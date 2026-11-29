import { expect, test } from '@playwright/test';

/**
 * M11 performance budget (TESTING.md): a 150-node canvas pans at 60 fps. 150 is the most before performance mode
 * (SIM-23) turns edge animation and live counts down, so this is the heaviest full-detail canvas. The pan is a real
 * trackpad scroll (Playwright's wheel, one step per frame) for about a second, while the page records every frame's
 * time.
 * Budget: frames average at most 1000/55 ms, and at most 5 % take longer than 2 frames (33 ms).
 */
test('150-node canvas pans at 60 fps', async ({ page }) => {
  const nodes = Array.from({ length: 150 }, (_, i) => ({
    id: `n${i}`,
    type: 'Filter',
    position: { x: (i % 15) * 220, y: Math.floor(i / 15) * 90 },
    config: { expr: 'amount > 0' },
  }));
  // A chain through every node: each edge is drawn (and animated) too.
  const edges = nodes.slice(1).map((n, i) => ({
    id: `e${i}`,
    source: `n${i}`,
    sourceHandle: 'main',
    target: n.id,
    targetHandle: 'main',
  }));
  const big = {
    schemaVersion: 1,
    id: 'p_perf',
    name: 'Perf',
    updatedAt: '2026-11-15T00:00:00Z',
    seed: 42,
    nodes,
    edges,
    data: { refTables: [] },
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  await page.goto('/#/pipelines');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'perf.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(big)),
  });
  await page.getByRole('link', { name: 'Perf' }).click();
  await expect(page.locator('.react-flow__node')).toHaveCount(150, { timeout: 15_000 });
  // Full detail: performance mode is not on at 150.
  await expect(page.getByText('Edge animation and live counts are reduced to keep it smooth.')).toHaveCount(
    0,
  );
  // Let the first render and its animations settle.
  await page.waitForTimeout(500);

  // A frame recorder in the page, then a real pan (Playwright's input), about a second.
  const pane = page.locator('.react-flow__pane');
  const box = (await pane.boundingBox())!;
  const before = await page
    .locator('.react-flow__viewport')
    .evaluate((v) => (v as HTMLElement).style.transform);
  await page.evaluate(() => {
    const w = window as unknown as { __frames: number[]; __rec: boolean };
    w.__frames = [];
    w.__rec = true;
    const tick = (t: number) => {
      w.__frames.push(t);
      if (w.__rec) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const x0 = box.x + box.width / 2;
  const y0 = box.y + box.height / 2;
  // The canvas pans by scrolling (panOnScroll; a left drag selects, the middle and right buttons drag): a trackpad
  // pan, one wheel step per frame.
  await page.mouse.move(x0, y0);
  for (let step = 1; step <= 60; step++) {
    await page.mouse.wheel(8, 3);
    await page.waitForTimeout(16);
  }
  const r = await page.evaluate(() => {
    const w = window as unknown as { __frames: number[]; __rec: boolean };
    w.__rec = false;
    return { frames: w.__frames.slice(1).map((v, i) => v - w.__frames[i]!) };
  });
  const after = await page
    .locator('.react-flow__viewport')
    .evaluate((v) => (v as HTMLElement).style.transform);
  const moved = after !== before;
  expect(moved).toBe(true);
  const mean = r.frames.reduce((s, f) => s + f, 0) / r.frames.length;
  const long = r.frames.filter((f) => f > 33.4).length / r.frames.length;
  test.info().annotations.push({
    type: 'pan',
    description: `${r.frames.length} frames, mean ${mean.toFixed(1)} ms (${(1000 / mean).toFixed(0)} fps), ${(long * 100).toFixed(1)} % over 2 frames`,
  });
  expect({ mean: mean <= 1000 / 55, long: long <= 0.05 }).toEqual({ mean: true, long: true });
});
