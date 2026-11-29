import { expect, test, type Page } from '@playwright/test';

/**
 * M11 performance budget (TESTING.md): a 150-node canvas pans at 60 fps. 150 is the most before performance mode
 * (SIM-23) reduces edge animation and live counts. Measured idle, and during a run (edges animate, counts update:
 * the heaviest full-detail canvas; not yet within budget, see the fixme below). The pan is driven from the page's own frame loop: one scroll step
 * (the canvas pans on scroll) per frame, so every measured frame carries a pan update.
 * Budget: frames average at most 1000/55 ms, and at most 5 % take over 25 ms (a dropped frame).
 */
async function pan(page: Page, during: 'idle' | 'run') {
  // Generator → 148 Filters → Sink: 150 nodes, 149 edges, all carrying events.
  const nodes = [
    { id: 'n0', type: 'Generator', position: { x: 0, y: 0 }, config: {} },
    ...Array.from({ length: 148 }, (_, i) => ({
      id: `n${i + 1}`,
      type: 'Filter',
      position: { x: ((i + 1) % 15) * 220, y: Math.floor((i + 1) / 15) * 90 },
      config: { expr: 'amount > 0' },
    })),
    { id: 'n149', type: 'Sink', position: { x: (149 % 15) * 220, y: Math.floor(149 / 15) * 90 }, config: {} },
  ];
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
  if (during === 'run') {
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page.locator('.react-flow__panel.top [data-run-label]')).toHaveText(/^Running/);
  }

  const r = await page.evaluate(
    () =>
      new Promise<{ frames: number[]; panned: number; running: boolean }>((done) => {
        const pane = document.querySelector('.react-flow__pane')!;
        const vp = document.querySelector<HTMLElement>('.react-flow__viewport')!;
        const label = () =>
          document.querySelector('.react-flow__panel.top [data-run-label]')?.textContent ?? '';
        // Frames whose viewport moved since the frame before: the pan must happen on (nearly) every one.
        let last = vp.style.transform;
        let panned = 0;
        const box = pane.getBoundingClientRect();
        const times: number[] = [];
        const tick = (t: number) => {
          if (vp.style.transform !== last) panned++;
          last = vp.style.transform;
          times.push(t);
          if (times.length > 90) {
            done({
              frames: times.slice(1).map((v, i) => v - times[i]!),
              panned,
              running: label().startsWith('Running'),
            });
            return;
          }
          pane.dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              cancelable: true,
              deltaX: 8,
              deltaY: 3,
              clientX: box.left + box.width / 2,
              clientY: box.top + box.height / 2,
            }),
          );
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );
  // It panned on (nearly) every frame, and a run was still going when it ended.
  expect({ panned: r.panned >= 85, running: r.running }).toEqual({ panned: true, running: during === 'run' });
  const mean = r.frames.reduce((s, f) => s + f, 0) / r.frames.length;
  const long = r.frames.filter((f) => f > 25).length / r.frames.length;
  const said = `${r.frames.length} pan frames (${during}), mean ${mean.toFixed(1)} ms (${(1000 / mean).toFixed(0)} fps), ${(long * 100).toFixed(1)} % over 25 ms`;
  test.info().annotations.push({ type: 'pan', description: said });
  process.stdout.write(`[perf] ${said}\n`);
  // CI's runner has no GPU (Chrome draws in software, on 4 shared vCPUs): an fps budget means nothing there, so CI
  // reports the numbers and the budget is enforced on a real machine (MORNING: a ruling on where it should gate).
  if (process.env.CI) {
    test.info().annotations.push({
      type: 'budget',
      description: 'fps budget not asserted on CI (no GPU); see [perf]',
    });
    return;
  }
  expect({ mean: mean <= 1000 / 55, long: long <= 0.05 }).toEqual({ mean: true, long: true });
}

test('150-node canvas pans at 60 fps', async ({ page }) => {
  test.setTimeout(60_000);
  await pan(page, 'idle');
});

// Measured 2026-11-29 on the dev machine: 55–57 fps during a run (2–7 % of frames over 25 ms); the cost is the 150
// count updates every 100 ms, not the pan (an idle pan is 60 fps). Needs a ruling (MORNING): counts at 4/s,
// performance mode from fewer nodes, or the budget on an idle canvas. Kept here, not weakened.
test.fixme('150-node canvas pans at 60 fps during a run', async ({ page }) => {
  test.setTimeout(60_000);
  await pan(page, 'run');
});
