import { AppError } from '@sl/errors';
import type { Connection } from '@sl/flink';
import { TooltipProvider } from '@sl/ui';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

const shell = vi.hoisted(() => ({ saveFile: vi.fn() }));
vi.mock('./tauri', () => shell);
const { ExportDialog } = await import('./ExportDialog');

const pay: Connection = {
  id: 'p1',
  name: 'payments-prod',
  url: 'https://pay:8081',
  kind: 'standalone',
  env: 'prod',
  readOnly: false,
  basePath: '',
  auth: { type: 'none' },
  headers: [],
  transport: { type: 'direct' },
  timeoutMs: 10_000,
  pollMs: 5_000,
};
function Harness() {
  const [open, setOpen] = useState(true);
  return (
    <TooltipProvider>
      <ExportDialog open={open} onOpenChange={setOpen} connections={[pay]} />
    </TooltipProvider>
  );
}

describe('CONN-08 export through Save as… (D03c)', () => {
  it('a cancelled Save as… keeps the dialog; a saved one closes it', async () => {
    shell.saveFile
      .mockReset()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('/x/streamlab-connections.json');
    render(<Harness />);
    const d = screen.getByRole('dialog', { name: 'Export connections' });
    await userEvent.click(within(d).getByRole('button', { name: 'Save file' }));
    await vi.waitFor(() => expect(shell.saveFile).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('dialog', { name: 'Export connections' })).toBeInTheDocument();
    await userEvent.click(within(d).getByRole('button', { name: 'Save file' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(shell.saveFile.mock.calls[0]![0]).toBe('streamlab-connections.json');
  });
  it('FILE-SAVE-FAILED shows inside the dialog (a modal hides toasts); Try again saves again', async () => {
    shell.saveFile
      .mockReset()
      .mockRejectedValueOnce(new AppError('FILE-SAVE-FAILED', { file: 'streamlab-connections.json' }))
      .mockResolvedValueOnce('/x/streamlab-connections.json');
    render(<Harness />);
    const d = screen.getByRole('dialog', { name: 'Export connections' });
    await userEvent.click(within(d).getByRole('button', { name: 'Save file' }));
    expect(
      await within(d).findByText(
        /streamlab-connections\.json could not be saved there\. Choose another folder/,
      ),
    ).toBeInTheDocument();
    await userEvent.click(within(d).getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(shell.saveFile).toHaveBeenCalledTimes(2);
  });
});
