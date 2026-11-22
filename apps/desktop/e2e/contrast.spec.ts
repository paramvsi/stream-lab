import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/**
 * M11 (ruled 2026-11-22): the contrast pass jsdom can not do. The desktop screens in a real browser, against the fake
 * cluster (the dev server runs with VITE_FAKE_CLUSTER=1: playwright.desktop.config.ts), each checked by axe's
 * color-contrast rule (WCAG AA) at both viewports. The other axe rules run in jsdom (src/a11y.test.tsx).
 */
const contrast = async (page: Page, where: string, only?: string) => {
  // A toast (e.g. "Saved …") times out on its own and fades while axe measures (seen at 1.02:1 mid-fade): a screen
  // waits for it to go. Toasts are measured on their own (`only: '.sl-toast'`), as soon as one has settled.
  if (!only) await expect(page.locator('.sl-toast')).toHaveCount(0, { timeout: 10_000 });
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
  // Text over the background grid (.sl-grid): axe can not measure a gradient, so the worst pixel under each text is
  // worked out here (each node and line inside the text's box, at the opacity the grid's fade leaves there), then
  // axe measures everything else with the grid hidden.
  const overGrid = await page.evaluate(gridWorst);
  await page.addStyleTag({ content: '.sl-grid { visibility: hidden !important; }' });
  const builder = new AxeBuilder({ page }).withRules(['color-contrast']);
  const r = await (only ? builder.include(only) : builder).analyze();
  await page.evaluate(() =>
    document
      .querySelectorAll('style')
      .forEach((s) => s.textContent?.includes('.sl-grid { visibility') && s.remove()),
  );
  // Text axe could not measure counts too (audit of 089b422): a pass must mean every text was measured. One it left
  // because it overlaps another element is measured here, against what is drawn under its centre.
  const bad = r.violations.flatMap((v) =>
    v.nodes.map((n) => `${n.target.join(' ')}: ${n.any[0]?.message ?? v.help}`),
  );
  for (const n of r.incomplete.flatMap((v) => v.nodes)) {
    const sel = n.target.join(' ');
    const why = n.any[0]?.message ?? '';
    const measured = /overlaps other elements|obscured/.test(why)
      ? await page.evaluate(underCentre, sel)
      : null;
    if (measured === null) bad.push(`${sel}: ${why}`);
    else if (measured.ratio < measured.need)
      bad.push(`${sel}: ${measured.ratio.toFixed(2)}:1 (needs ${measured.need})`);
  }
  bad.push(...overGrid);
  expect({ where, bad }).toEqual({ where, bad: [] });
};

/**
 * In the page: for each text element drawn over a visible .sl-grid, the lowest contrast between its colour and the
 * grid's darkest pixel inside its box: a rose node (radial, 1.5 px) or a line (1 px), times the layer's opacity and
 * its mask (an ellipse fading from the top left: alpha 1 at the corner to 0 at 70 % of it). Returns the failures.
 */
function gridWorst(): string[] {
  const hex = (v: string) => {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [255, 255, 255];
  };
  const lum = ([r, g, b]: number[]) =>
    [r!, g!, b!]
      .map((c) => c / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
      .reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i]!, 0);
  const ratio = (a: number[], b: number[]) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
    return (x + 0.05) / (y + 0.05);
  };
  const css = getComputedStyle(document.documentElement);
  const color = (name: string) => {
    const probe = document.createElement('span');
    probe.style.color = css.getPropertyValue(name).trim();
    document.body.append(probe);
    const c = hex(getComputedStyle(probe).color);
    probe.remove();
    return c;
  };
  const node = color('--sl-color-rose-500');
  const line = color('--sl-color-line');
  const out: string[] = [];
  for (const grid of document.querySelectorAll<HTMLElement>('.sl-grid')) {
    const g = grid.getBoundingClientRect();
    if (!g.width || getComputedStyle(grid).visibility === 'hidden') continue;
    const opacity = Number(getComputedStyle(grid).opacity);
    const parent = grid.parentElement!;
    const base = hex(getComputedStyle(parent).backgroundColor);
    // The mask's alpha at a point (radial-gradient(ellipse 70% 100% at 0 0, black, transparent 70%)).
    // The mask as the page has it: the fade below, or none (full strength). Any other mask is not modelled: say so.
    const maskCss = getComputedStyle(grid).maskImage || getComputedStyle(grid).webkitMaskImage;
    const faded =
      /radial-gradient\(70% 100% at 0(px|%)? 0(px|%)?, (rgb\(0, 0, 0\)|black), (rgba\(0, 0, 0, 0\)|transparent) 70%\)/.test(
        maskCss,
      );
    if (maskCss && maskCss !== 'none' && !faded) {
      out.push(`.sl-grid mask not modelled: ${maskCss}`);
      continue;
    }
    const mask = (x: number, y: number) => {
      if (!faded) return 1;
      const d = Math.hypot((x - g.left) / (0.7 * g.width), (y - g.top) / g.height);
      return Math.max(0, 1 - d / 0.7);
    };
    const blend = (fg: number[], a: number) => base.map((b, i) => a * fg[i]! + (1 - a) * b);
    const texts = [...parent.querySelectorAll<HTMLElement>('h1,h2,h3,p,span,a,button,label,li')].filter(
      (el) => !grid.contains(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()),
    );
    for (const el of texts) {
      const b = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      if (hex(st.backgroundColor).join() !== '255,255,255' && st.backgroundColor !== 'rgba(0, 0, 0, 0)')
        continue;
      const fg = hex(st.color);
      const size = parseFloat(st.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(st.fontWeight) >= 700);
      let worst = Infinity;
      // Each node is centred in its 80 px tile, and the tile is shifted back 40 px (background-position), so
      // nodes sit at 80k on both axes: on the line crossings. The mask is strongest toward the top left, so each
      // line's darkest pixel inside the box is the one nearest that corner: the box's top (vertical lines) or its
      // left (horizontal ones).
      // Chrome rounds a fractional grid origin and draws a node as a disc about 4 px wide: a feature up to 2 px
      // outside the box can still be drawn inside it, so the search reaches 2 px past each edge.
      const first = (from: number) => g.left + 80 * Math.ceil((from - 2 - g.left) / 80);
      const firstY = (from: number) => g.top + 80 * Math.ceil((from - 2 - g.top) / 80);
      for (let x = first(b.left); x <= b.right + 2; x += 80)
        for (let y = firstY(b.top); y <= b.bottom + 2; y += 80)
          worst = Math.min(worst, ratio(fg, blend(node, opacity * mask(x, y))));
      for (let x = first(b.left); x <= b.right + 2; x += 80)
        worst = Math.min(worst, ratio(fg, blend(line, opacity * mask(x, b.top))));
      for (let y = firstY(b.top); y <= b.bottom + 2; y += 80)
        worst = Math.min(worst, ratio(fg, blend(line, opacity * mask(b.left, y))));
      const need = large ? 3 : 4.5;
      if (worst < need)
        out.push(
          `${el.tagName.toLowerCase()} "${el.textContent!.trim().slice(0, 40)}" over the grid: ${worst.toFixed(2)}:1 (needs ${need})`,
        );
    }
  }
  return out;
}

/** In the page: the contrast of `sel`'s text against the first opaque background drawn under its centre. */
function underCentre(sel: string): { ratio: number; need: number } | null {
  const el = document.querySelector<HTMLElement>(sel);
  if (!el) return null;
  el.scrollIntoView({ block: 'nearest' }); // a row below a list's scroll edge: measure it where it can be seen
  const rgb = (v: string) => {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(v);
    return m
      ? { c: [Number(m[1]), Number(m[2]), Number(m[3])], a: m[4] === undefined ? 1 : Number(m[4]) }
      : null;
  };
  const lum = (c: number[]) =>
    c
      .map((x) => x / 255)
      .map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
      .reduce((s, x, i) => s + x * [0.2126, 0.7152, 0.0722][i]!, 0);
  const b = el.getBoundingClientRect();
  const stack = document.elementsFromPoint(b.left + b.width / 2, b.top + b.height / 2);
  const bg = stack.map((e) => rgb(getComputedStyle(e).backgroundColor)).find((x) => x && x.a === 1);
  const st = getComputedStyle(el);
  const fg = rgb(st.color);
  if (!bg || !fg || fg.a !== 1) return null;
  const [x, y] = [lum(fg.c), lum(bg.c)].sort((p, q) => q - p) as [number, number];
  const size = parseFloat(st.fontSize);
  const large = size >= 24 || (size >= 18.66 && Number(st.fontWeight) >= 700);
  return { ratio: (x + 0.05) / (y + 0.05), need: large ? 3 : 4.5 };
}

test('desktop screens pass AA contrast (color-contrast) against a fake cluster', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto('/');
  // The grid keeps its own faint opacity (DESIGN_SYSTEM: subtle) once the entrance animation ends.
  await expect.poll(() => page.locator('.sl-grid').evaluate((g) => getComputedStyle(g).opacity)).toBe('0.6');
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
  // The success toast, settled (it lasts 4 s, TOAST_MS.success; measuring takes well under 1 s).
  await expect(page.locator('.sl-toast').getByText('Saved payments-prod.')).toBeVisible();
  await contrast(page, 'Toast · success', '.sl-toast');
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
