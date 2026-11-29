import { AppError } from '@sl/errors';
import { termById } from '@sl/course';
import { ToastProvider, TooltipProvider } from '@sl/ui';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const shell = vi.hoisted(() => ({ inTauri: vi.fn(() => true), openExternal: vi.fn() }));
vi.mock('./tauri', () => shell);
const { Explain } = await import('./Explain');

const show = async () => {
  render(
    <TooltipProvider>
      <ToastProvider>
        <Explain term="backpressure" label="Explain backpressure" />
      </ToastProvider>
    </TooltipProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Explain backpressure' }));
  return within(await screen.findByRole('dialog', { name: 'Backpressure' })).getByRole('link', {
    name: /Flink docs/,
  });
};

describe('JOB-10 · the docs link in the shell (a WebView does not open target=_blank)', () => {
  beforeEach(() => {
    shell.openExternal.mockReset();
    shell.inTauri.mockReturnValue(true);
  });
  it('opens the Flink docs page through the opener, not the WebView', async () => {
    shell.openExternal.mockResolvedValue(undefined);
    const link = await show();
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(shell.openExternal).toHaveBeenCalledWith(termById('backpressure')!.docs);
  });
  it('LINK-OPEN-FAILED: in the drawer (a modal hides toasts), naming the link; Try again opens it again', async () => {
    const url = termById('backpressure')!.docs;
    shell.openExternal
      .mockRejectedValueOnce(new AppError('LINK-OPEN-FAILED', { url }))
      .mockResolvedValueOnce(undefined);
    fireEvent.click(await show());
    const d = screen.getByRole('dialog', { name: 'Backpressure' });
    expect(
      await within(d).findByText(`Stream Lab could not open ${url} in your browser.`, { exact: false }),
    ).toBeTruthy();
    await userEvent.click(within(d).getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(shell.openExternal).toHaveBeenCalledTimes(2));
  });
  it('in a plain browser the link is left to the browser', async () => {
    shell.inTauri.mockReturnValue(false);
    const link = await show();
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(shell.openExternal).not.toHaveBeenCalled();
  });
});

describe('audit of 5262532', () => {
  beforeEach(() => {
    shell.openExternal.mockReset();
    shell.inTauri.mockReturnValue(true);
  });
  const url = () => termById('backpressure')!.docs;
  const reopen = async () => {
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Explain backpressure' }));
    return screen.findByRole('dialog', { name: 'Backpressure' });
  };
  it('#1 closing the drawer clears the error; a failure that lands after a close is not shown on reopen', async () => {
    shell.openExternal.mockRejectedValueOnce(new AppError('LINK-OPEN-FAILED', { url: url() }));
    fireEvent.click(await show());
    await screen.findByText(/could not open/);
    let d = await reopen();
    expect(within(d).queryByText(/could not open/)).toBeNull();
    let fail: (e: unknown) => void = () => {};
    shell.openExternal.mockImplementationOnce(() => new Promise((_, j) => (fail = j)));
    fireEvent.click(within(d).getByRole('link', { name: /Flink docs/ }));
    await userEvent.keyboard('{Escape}');
    fail(new AppError('LINK-OPEN-FAILED', { url: url() }));
    await userEvent.click(screen.getByRole('button', { name: 'Explain backpressure' }));
    d = await screen.findByRole('dialog', { name: 'Backpressure' });
    await new Promise((r) => setTimeout(r, 20));
    expect(within(d).queryByText(/could not open/)).toBeNull();
  });
  it('#2 Try again keeps focus on its button while it runs; on success focus goes to the link', async () => {
    shell.openExternal.mockRejectedValueOnce(new AppError('LINK-OPEN-FAILED', { url: url() }));
    fireEvent.click(await show());
    const d = screen.getByRole('dialog', { name: 'Backpressure' });
    const again = await within(d).findByRole('button', { name: 'Try again' });
    let ok: () => void = () => {};
    shell.openExternal.mockImplementationOnce(() => new Promise<void>((r) => (ok = r)));
    again.focus();
    await userEvent.keyboard('{Enter}');
    expect(again).toHaveFocus();
    ok();
    await vi.waitFor(() => expect(within(d).getByRole('link', { name: /Flink docs/ })).toHaveFocus());
    expect(within(d).queryByText(/could not open/)).toBeNull();
  });
});

describe('audit of 5607a54', () => {
  beforeEach(() => {
    shell.openExternal.mockReset();
    shell.inTauri.mockReturnValue(true);
  });
  const url = () => termById('backpressure')!.docs;
  it('#1 the latest attempt wins: an older one failing after a newer one opened the page shows nothing', async () => {
    const link = await show();
    let failOld: (e: unknown) => void = () => {};
    shell.openExternal
      .mockImplementationOnce(() => new Promise((_, j) => (failOld = j)))
      .mockResolvedValueOnce(undefined);
    fireEvent.click(link);
    fireEvent.click(link);
    await new Promise((r) => setTimeout(r, 10));
    failOld(new AppError('LINK-OPEN-FAILED', { url: url() }));
    // The banner fills its live region a frame after it mounts: give it time to appear if it were going to.
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/could not open/)).toBeNull();
  });
  it('#2 success does not take focus from where the user moved it', async () => {
    shell.openExternal.mockRejectedValueOnce(new AppError('LINK-OPEN-FAILED', { url: url() }));
    fireEvent.click(await show());
    const d = screen.getByRole('dialog', { name: 'Backpressure' });
    const again = await within(d).findByRole('button', { name: 'Try again' });
    let ok: () => void = () => {};
    shell.openExternal.mockImplementationOnce(() => new Promise<void>((r) => (ok = r)));
    again.focus();
    await userEvent.keyboard('{Enter}');
    const close = within(d).getByRole('button', { name: /Close/ });
    close.focus();
    ok();
    await new Promise((r) => setTimeout(r, 50));
    expect(close).toHaveFocus();
  });
});

describe('audit of 19bd8fb #3', () => {
  beforeEach(() => {
    shell.openExternal.mockReset();
    shell.inTauri.mockReturnValue(true);
  });
  it('focus moves to the link as the retry succeeds, in the same task (no frame for a render to race)', async () => {
    shell.openExternal.mockRejectedValueOnce(
      new AppError('LINK-OPEN-FAILED', { url: termById('backpressure')!.docs }),
    );
    fireEvent.click(await show());
    const d = screen.getByRole('dialog', { name: 'Backpressure' });
    const again = await within(d).findByRole('button', { name: 'Try again' });
    let ok: () => void = () => {};
    shell.openExternal.mockImplementationOnce(() => new Promise<void>((r) => (ok = r)));
    again.focus();
    fireEvent.click(again);
    await act(async () => {
      ok();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(within(d).getByRole('link', { name: /Flink docs/ })).toHaveFocus();
  });
});
