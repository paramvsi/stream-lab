import { AppError } from '@sl/errors';
import { TransportError, type Connection } from '@sl/flink';
import { describe, expect, it, vi } from 'vitest';
import { deleteSecrets, saveSecrets, tauriHttp } from './tauri';

const c = { id: 'a', name: 'payments-prod' } as Connection;

describe('tauriHttp', () => {
  it('sends the connection, the request and the inline secrets to flink_request', async () => {
    const call = vi.fn().mockResolvedValue({ status: 200, headers: {}, body: '{}', url: 'https://h' });
    const http = tauriHttp(c, { login: 's3cret' }, call);
    await expect(http({ method: 'GET', path: '/config' })).resolves.toMatchObject({ status: 200 });
    expect(call).toHaveBeenCalledWith('flink_request', {
      conn: c,
      req: { method: 'GET', path: '/config' },
      inline: { login: 's3cret' },
    });
  });
  it('a typed failure kind becomes a TransportError for fromTransport()', async () => {
    const call = vi.fn().mockRejectedValue({ kind: 'refused', host: 'h', port: 8081 });
    const e = await tauriHttp(c, undefined, call)({ method: 'GET', path: '/' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TransportError);
    expect((e as TransportError).failure).toEqual({ kind: 'refused', host: 'h', port: 8081 });
  });
  it('CONN-KEYCHAIN: a keychain failure names the connection', async () => {
    const call = vi.fn().mockRejectedValue({ kind: 'keychain', host: 'h' });
    const e = await tauriHttp(c, undefined, call)({ method: 'GET', path: '/' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).code).toBe('CONN-KEYCHAIN');
    expect((e as AppError).params).toEqual({ conn: 'payments-prod' });
  });
  it('anything else is CONN-IO, never the raw text', async () => {
    const call = vi.fn().mockRejectedValue('panic: something internal');
    const e = await tauriHttp(c, undefined, call)({ method: 'GET', path: '/' }).catch((x: unknown) => x);
    expect((e as AppError).code).toBe('CONN-IO');
  });
});

describe('saveSecrets', () => {
  it('writes each secret, and CONN-KEYCHAIN when the keychain refuses', async () => {
    const ok = vi.fn().mockResolvedValue(undefined);
    await saveSecrets('p', [{ key: 'streamlab/a/login', value: 'x' }], ok);
    expect(ok).toHaveBeenCalledWith('secret_set', { key: 'streamlab/a/login', value: 'x' });
    const no = vi.fn().mockRejectedValue('denied');
    const e = await saveSecrets('p', [{ key: 'k', value: 'v' }], no).catch((x: unknown) => x);
    expect((e as AppError).code).toBe('CONN-KEYCHAIN');
  });
});

describe('deleteSecrets', () => {
  it('tries every key; any failure is CONN-KEYCHAIN-DELETE naming the connection', async () => {
    const call = vi.fn(async (_c: string, a?: Record<string, unknown>) => {
      if (a?.key === 'b') throw new Error('denied');
    });
    const e = await deleteSecrets('payments-prod', ['a', 'b', 'c'], call).catch((x: unknown) => x);
    expect(call.mock.calls.map((c) => c[1]?.key)).toEqual(['a', 'b', 'c']);
    expect((e as AppError).code).toBe('CONN-KEYCHAIN-DELETE');
    expect((e as AppError).params).toEqual({ conn: 'payments-prod' });
  });
});

describe('openExternal', () => {
  it('a refusal is LINK-OPEN-FAILED naming the link', async () => {
    vi.doMock('@tauri-apps/plugin-opener', () => ({
      openUrl: vi.fn().mockRejectedValue('not allowed by scope'),
    }));
    const { openExternal } = await import('./tauri');
    const e = await openExternal('https://nightlies.apache.org/flink/x').catch((x: unknown) => x);
    expect((e as AppError).code).toBe('LINK-OPEN-FAILED');
    expect((e as AppError).params).toEqual({ url: 'https://nightlies.apache.org/flink/x' });
    vi.doUnmock('@tauri-apps/plugin-opener');
  });
});

describe('saveFile (Save as… in the shell)', () => {
  const inShell = async (fn: () => Promise<void>) => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    try {
      await fn();
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    }
  };
  it('asks Rust (save_text) with the name and text; a cancel is null; a failure is FILE-SAVE-FAILED', () =>
    inShell(async () => {
      const call = vi.fn().mockResolvedValueOnce('/Users/x/Downloads/jm.log').mockResolvedValueOnce(null);
      const { saveFile } = await import('./tauri');
      await expect(saveFile('jm.log', 'line', 'text/plain', call)).resolves.toBe('/Users/x/Downloads/jm.log');
      expect(call).toHaveBeenCalledWith('save_text', { name: 'jm.log', text: 'line' });
      await expect(saveFile('jm.log', 'line', 'text/plain', call)).resolves.toBeNull();
      const e = await saveFile(
        'jm.log',
        'line',
        'text/plain',
        vi.fn().mockRejectedValue('Permission denied'),
      ).catch((x: unknown) => x);
      expect((e as AppError).code).toBe('FILE-SAVE-FAILED');
      expect((e as AppError).params).toEqual({ file: 'jm.log' });
    }));
});
