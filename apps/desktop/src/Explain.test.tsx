import { AppError } from '@sl/errors';
import { termById } from '@sl/course';
import { ToastProvider, TooltipProvider } from '@sl/ui';
import { fireEvent, render, screen, within } from '@testing-library/react';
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
