import { AppError } from '@sl/errors';
import type { Connection, FlinkHttp } from '@sl/flink';
import { ToastProvider, TooltipProvider } from '@sl/ui';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

// Save as… in the shell (saveFile mocked); the browser download is covered in Logs.test.tsx.
const shell = vi.hoisted(() => ({ saveFile: vi.fn() }));
vi.mock('./tauri', () => shell);
const { Logs, savedLogName } = await import('./Logs');

const conn = { id: 'c1', name: 'payments-prod' } as unknown as Connection;
const ok = (body: string) => ({ status: 200, headers: {}, url: '', body });
const http: FlinkHttp = async (r) =>
  r.path === '/taskmanagers'
    ? ok('{"taskmanagers":[]}')
    : r.path === '/jobmanager/logs'
      ? ok(JSON.stringify({ logs: [{ name: 'jobmanager.log', size: 20, mtime: 1 }] }))
      : ok('2026-11-17 12:04:01,210 INFO  x [] - ready');

describe('D18 Download through Save as… (FILE-SAVE-FAILED)', () => {
  it('saves the whole file under its name; a failure is a toast naming it; Try again saves again', async () => {
    shell.saveFile
      .mockRejectedValueOnce(new AppError('FILE-SAVE-FAILED', { file: 'x' }))
      .mockResolvedValueOnce('/x');
    render(
      <TooltipProvider>
        <ToastProvider>
          <Logs c={conn} transport={() => http} />
        </ToastProvider>
      </TooltipProvider>,
    );
    const dl = await screen.findByRole('button', { name: 'Download' });
    await vi.waitFor(() => expect(dl).not.toHaveAttribute('aria-disabled'));
    await userEvent.click(dl);
    const name = savedLogName('payments-prod', null, 'jobmanager.log');
    expect(shell.saveFile).toHaveBeenCalledWith(
      name,
      '2026-11-17 12:04:01,210 INFO  x [] - ready',
      'text/plain',
    );
    expect(await screen.findByText(/could not be saved there/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(shell.saveFile).toHaveBeenCalledTimes(2));
    expect(shell.saveFile.mock.calls[1]![0]).toBe(name);
  });
});
