import { ToastProvider, TooltipProvider } from '@sl/ui';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { fakeCluster as cluster } from './fakeCluster';

/**
 * M11 a11y sweep (TESTING.md: axe on every story and route, 0 violations), in jsdom, through the real app against
 * one fake cluster: the screens and overlays listed in the test, each in a loaded state.
 * ponytail: contrast is not checked here (jsdom has no layout), and no real-browser contrast pass of the desktop
 * screens exists yet (only apps/desktop/e2e/connection-form.spec.ts): MORNING. Not covered here: error and offline
 * states, empty states other than "No exceptions" (kept: the heading fix's state), LOG-GONE, the form's validation
 * and Test steps, and the Stop dialog's progress and failure steps.
 */
const check = async (where: string) => {
  // Live regions fill on the next frame; check them with their content.
  await act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
  const res = await axe.run(document.body, {
    // jsdom has no layout, so contrast can not be measured (see the note above). Region: as the stories test.
    rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
  });
  expect({
    where,
    violations: res.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`),
  }).toEqual({ where, violations: [] });
};
const gone = (el: HTMLElement) => vi.waitFor(() => expect(el.isConnected).toBe(false));

describe('M11 · A11Y · desktop screens', () => {
  it('the listed screens and overlays, loaded, have 0 axe violations', async () => {
    render(
      <TooltipProvider>
        <ToastProvider>
          <App transport={() => cluster} />
        </ToastProvider>
      </TooltipProvider>,
    );
    await check('Welcome (D01)');
    await userEvent.click(screen.getByRole('button', { name: 'Add a connection' }));
    await check('Kind picker (C01)');
    await userEvent.click(screen.getByRole('radio', { name: /Self-managed/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await check('Connection form (D02)');
    await userEvent.type(screen.getByLabelText(/^Name/), 'payments-prod');
    await userEvent.selectOptions(screen.getByLabelText(/^Environment/), 'prod');
    await userEvent.type(screen.getByLabelText(/JobManager REST URL/), 'http://prod:8081');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('heading', { level: 1, name: 'Fleet' });
    await screen.findByText('Healthy');
    await check('Fleet (D04)');

    await userEvent.click(screen.getByRole('button', { name: 'Connections' }));
    await check('Connections (D03)');
    await userEvent.click(screen.getByRole('button', { name: 'Import' }));
    const imp = screen.getByRole('dialog', { name: 'Import connections' });
    await check('Import (D03b)');
    await userEvent.keyboard('{Escape}');
    await gone(imp);
    await userEvent.click(screen.getByRole('button', { name: 'Export' }));
    const exp = screen.getByRole('dialog', { name: 'Export connections' });
    await check('Export (D03c)');
    await userEvent.keyboard('{Escape}');
    await gone(exp);
    await userEvent.click(screen.getByRole('button', { name: 'Remove payments-prod' }));
    const rm = screen.getByRole('dialog', { name: 'Remove "payments-prod"?' });
    await check('Remove connection (D03d)');
    await userEvent.keyboard('{Escape}');
    await gone(rm);

    await userEvent.click(screen.getByRole('button', { name: 'Fleet' }));
    (document.activeElement as HTMLElement).blur();
    await userEvent.keyboard('{Meta>}k{/Meta}');
    await userEvent.type(screen.getByRole('combobox', { name: 'Search commands' }), 'all connections');
    await userEvent.keyboard('{Enter}');
    const all = await screen.findByRole('table', { name: 'Jobs on all connections' });
    await within(all).findByRole('button', { name: 'refund-matcher' });
    await check('Jobs · all connections (X18)');
    await userEvent.click(screen.getByRole('button', { name: 'Save view' }));
    const sv = await screen.findByRole('dialog', { name: 'Save view' });
    await userEvent.click(within(sv).getByRole('button', { name: 'Save' })); // with its field error
    await check('Save view (X18), name missing');
    await userEvent.type(within(sv).getByLabelText(/^Name/), 'Failing in prod{Enter}');
    await gone(sv);
    await check('Jobs · all connections with a saved view (X18)');
    await userEvent.click(screen.getByRole('button', { name: 'Edit views' }));
    const ev = await screen.findByRole('dialog', { name: 'Edit views' });
    await check('Edit views (X18)');
    await userEvent.click(within(ev).getByRole('button', { name: 'Cancel' }));
    await gone(ev);
    await userEvent.click(screen.getByRole('button', { name: 'Fleet' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Open payments-prod' }));
    const tms = await screen.findByRole('table', { name: 'TaskManagers' });
    await check('Cluster (D05)');
    within(tms).getAllByRole('row')[1]!.focus();
    await userEvent.keyboard('{Enter}');
    const drawer = await screen.findByRole('dialog', { name: 'tm1-6d1f0c' });
    await check('TaskManager drawer (D05c)');
    await userEvent.keyboard('{Escape}');
    await gone(drawer);

    await userEvent.click(screen.getByRole('button', { name: 'Jobs' }));
    await screen.findByRole('button', { name: 'refund-matcher' });
    await check('Jobs (D07)');
    await userEvent.click(screen.getByRole('button', { name: 'refund-matcher' }));
    const ops = await screen.findByRole('table', { name: 'Operators' });
    await screen.findByRole('button', { name: 'Stop with savepoint' });
    await screen.findByText('backpressured 97%');
    await check('Job overview (D08)');
    await userEvent.click(screen.getByRole('button', { name: 'Explain backpressure' }));
    const explain = await screen.findByRole('dialog', { name: 'Backpressure' });
    await check('Explain this (D08f)');
    await userEvent.keyboard('{Escape}');
    await gone(explain);
    within(ops).getAllByRole('row')[1]!.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('table', { name: 'Subtasks' });
    await check('Operator panel · Subtasks (D09b)');
    await userEvent.click(screen.getByRole('tab', { name: /^Watermarks/ }));
    await screen.findByRole('table', { name: 'Watermarks' });
    await check('Operator panel · Watermarks (D09c)');
    for (const [tab, ready] of [
      ['History', 'Timeline'],
      ['Exceptions', 'No exceptions'],
      ['Checkpoints', 'Checkpoints'],
    ] as const) {
      await userEvent.click(screen.getByRole('tab', { name: new RegExp(`^${tab}`) }));
      // each tab in its loaded state: its heading, or (Checkpoints) its table
      if (tab === 'Checkpoints') {
        const t = await screen.findByRole('table', { name: ready });
        await vi.waitFor(() => expect(within(t).getAllByRole('row').length).toBe(3)); // header + 2 checkpoints
        await screen.findByText(/^Checkpoint 2 failed after/); // the failure banner (JOB-CKPT-FAIL) is on the page
      } else await screen.findByRole('heading', { name: ready });
      await check(`Job overview · ${tab}`);
    }
    await userEvent.click(screen.getByRole('tab', { name: /^Overview/ }));

    await userEvent.click(screen.getByRole('button', { name: 'Stop with savepoint' }));
    const stop = await screen.findByRole('dialog', { name: /with a savepoint\?/ });
    await check('Stop with savepoint (D15)');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel without a savepoint instead' }));
    await gone(stop);
    const cancel = await screen.findByRole('dialog', { name: 'Cancel refund-matcher on Production?' });
    await check('Cancel on Production, type to confirm (D15e)');
    await userEvent.keyboard('{Escape}');
    await gone(cancel);

    await userEvent.click(screen.getByRole('button', { name: 'Jobs' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cluster' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Logs' }));
    await screen.findByRole('table', { name: 'Log lines' });
    await check('Logs (D18)');
    (document.activeElement as HTMLElement).blur();
    await userEvent.keyboard('{Meta>}k{/Meta}');
    await screen.findByRole('option', { name: /^refund-matcher/ });
    await check('Command palette (G01)');
    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('?');
    await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    await check('Keyboard shortcuts (G02)');
    await userEvent.keyboard('{Escape}');
    await userEvent.keyboard('{Meta>},{/Meta}');
    await screen.findByRole('heading', { level: 1, name: 'Settings' });
    await check('Settings · General (D21)');
    await userEvent.click(screen.getByRole('tab', { name: 'About' }));
    await check('Settings · About (D21)');
  }, 60_000);
});
