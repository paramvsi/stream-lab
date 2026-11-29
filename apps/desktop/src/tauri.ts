import { invoke } from '@tauri-apps/api/core';
import { AppError } from '@sl/errors';
import { TransportError, type Connection, type FlinkHttp, type TransportFailure } from '@sl/flink';

type Invoke = (cmd: string, args: Record<string, unknown>) => Promise<unknown>;

/** True inside the Tauri shell (the browser dev server and tests have no IPC). */
export const inTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * The FlinkHttp the app uses in the shell: the Rust command flink_request (FLINK_API.md). It rejects with a typed
 * kind; `keychain` is CONN-KEYCHAIN, every other kind a TransportError the readers map with fromTransport().
 * inline: the form's typed secrets for Test before save (by part: login, gateway, proxy).
 */
export function tauriHttp(c: Connection, inline?: Record<string, string>, call: Invoke = invoke): FlinkHttp {
  return async (req) => {
    try {
      return (await call('flink_request', { conn: c, req, inline: inline ?? null })) as Awaited<
        ReturnType<FlinkHttp>
      >;
    } catch (e) {
      const kind = (e as { kind?: unknown } | null)?.kind;
      if (kind === 'keychain') throw new AppError('CONN-KEYCHAIN', { conn: c.name }, e);
      if (typeof kind === 'string') throw new TransportError(e as TransportFailure);
      throw new AppError('CONN-IO', { host: c.name, reason: 'the request failed' }, e);
    }
  };
}

/** Save a connection's secrets in the OS keychain (CONN-03). A failure is CONN-KEYCHAIN. */
export async function saveSecrets(
  conn: string,
  secrets: { key: string; value: string }[],
  call: Invoke = invoke,
): Promise<void> {
  try {
    for (const s of secrets) await call('secret_set', { key: s.key, value: s.value });
  } catch (e) {
    throw new AppError('CONN-KEYCHAIN', { conn }, e);
  }
}

/** Remove a connection's keychain entries (each is tried; a missing one is fine). A failure is CONN-KEYCHAIN-DELETE. */
export async function deleteSecrets(conn: string, keys: string[], call: Invoke = invoke): Promise<void> {
  const failed: unknown[] = [];
  for (const key of keys) await call('secret_delete', { key }).catch((e: unknown) => failed.push(e));
  if (failed.length) throw new AppError('CONN-KEYCHAIN-DELETE', { conn }, failed[0]);
}

/**
 * An external link in the user's browser (a WebView does not open target=_blank). Scoped in the capability to Flink's
 * docs pages; a failure is LINK-OPEN-FAILED.
 */
export async function openExternal(url: string): Promise<void> {
  const { openUrl } = await import('@tauri-apps/plugin-opener');
  try {
    await openUrl(url);
  } catch (e) {
    throw new AppError('LINK-OPEN-FAILED', { url }, e);
  }
}

/**
 * Save as… (D18 Download, D03c Export). In the shell: the native dialog and the write, in Rust (save_text); the
 * webview gets no file access. Resolves to where it was saved, or null when the user cancelled; a failure is
 * FILE-SAVE-FAILED. In a plain browser: a download of a blob (the browser asks, or saves to Downloads).
 */
export async function saveFile(
  name: string,
  text: string,
  type: string,
  call: Invoke = invoke,
): Promise<string | null> {
  if (!inTauri()) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    Object.assign(document.createElement('a'), { href: url, download: name }).click();
    // Revoked a moment later: some engines cancel a download whose URL is revoked straight after the click.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return name;
  }
  try {
    return (await call('save_text', { name, text })) as string | null;
  } catch (e) {
    throw new AppError('FILE-SAVE-FAILED', { file: name }, e);
  }
}
