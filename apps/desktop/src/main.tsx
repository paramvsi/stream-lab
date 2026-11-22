import '@sl/ui/src/fonts.css';
import '@sl/ui/styles.css';
import { ToastProvider, TooltipProvider } from '@sl/ui';
import { StrictMode, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { tauriSaved } from './saved';
import { deleteSecrets, inTauri, saveSecrets, tauriHttp } from './tauri';

// One store for the app's life (a new object each render would read the file again).
const saved = tauriSaved();

const render = (app: ReactNode) =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <TooltipProvider>
        <ToastProvider>{app}</ToastProvider>
      </TooltipProvider>
    </StrictMode>,
  );

// The browser contrast pass (apps/desktop/e2e/contrast.spec.ts) runs the dev server with VITE_FAKE_CLUSTER=1: one fake
// cluster. A build without it drops this branch (Vite replaces the variable), so no release can show fake data.
if (import.meta.env.VITE_FAKE_CLUSTER === '1')
  void import('./fakeCluster').then(({ fakeCluster }) =>
    render(<App transport={() => fakeCluster} test={() => fakeCluster} />),
  );
// In the shell, clusters are reached through flink_request; in a plain browser there is no transport.
else
  render(
    inTauri() ? (
      <App
        transport={(c) => tauriHttp(c)}
        test={(c, secret, more) =>
          tauriHttp(
            c,
            Object.fromEntries(
              Object.entries({ login: secret, ...more }).filter(
                // An empty proxy password is still the one to use (else Test looks in the keychain).
                ([k, v]) => v || (k === 'proxy' && c.transport.type === 'proxy' && !!c.transport.user),
              ),
            ),
          )
        }
        keep={saveSecrets}
        saved={saved}
        forget={deleteSecrets}
      />
    ) : (
      <App />
    ),
  );
