import { AppError, ErrorBanner } from '@sl/errors';
import { exportConnections, type Connection } from '@sl/flink';
import { Button, Dialog } from '@sl/ui';
import { Download } from 'lucide-react';
import { useRef, useState } from 'react';
import { saveFile } from './tauri';

/**
 * CONN-08 export (board D03c): which connections go into the file (each on by default), then Save file. The file
 * never holds tokens, passwords or keys (exportConnections). Saved through Save as… in the shell (a download in a
 * browser): cancelled, the dialog stays; a failure is FILE-SAVE-FAILED inside the dialog (a modal hides toasts).
 */
export function ExportDialog({
  open,
  onOpenChange,
  connections,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  connections: Connection[];
}) {
  const [off, setOff] = useState<Set<string>>(new Set());
  const chosen = connections.filter((c) => !off.has(c.id));
  const [error, setError] = useState<AppError | null>(null);
  const [saving, setSaving] = useState(false);
  // An answer after the dialog closed (or after a newer Save) is not shown.
  const attempt = useRef(0);
  const close = () => {
    attempt.current++;
    setOff(new Set()); // every connection on again next time (board D03c)
    setError(null);
    setSaving(false);
    onOpenChange(false);
  };
  const save = () => {
    const mine = ++attempt.current;
    setSaving(true);
    saveFile('streamlab-connections.json', exportConnections(chosen), 'application/json').then(
      (where) => {
        if (mine !== attempt.current) return;
        setSaving(false);
        if (where !== null) close();
      },
      (e: unknown) => {
        if (mine !== attempt.current) return;
        setSaving(false);
        setError(
          e instanceof AppError
            ? e
            : new AppError('FILE-SAVE-FAILED', { file: 'streamlab-connections.json' }, e),
        );
      },
    );
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => (o ? onOpenChange(true) : close())}
      title="Export connections"
      width={520}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button
            variant="primary"
            icon={<Download size={16} aria-hidden="true" />}
            onClick={save}
            loading={saving}
            {...(chosen.length ? {} : { disabledReason: 'Choose at least one connection.' })}
          >
            Save file
          </Button>
        </>
      }
    >
      {error && <ErrorBanner error={error} handles={new Set(['Try again'])} onAction={save} />}
      <p className="m-0">
        Exports names, addresses and settings as JSON. Tokens, passwords and keys are never exported.
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {connections.map((c) => (
          <li key={c.id}>
            <label className="flex items-center justify-between gap-4 rounded-lg border border-line px-4 py-2.5">
              <span className="font-semibold">{c.name}</span>
              <input
                type="checkbox"
                role="switch"
                className="sl-focus size-5 accent-rose-600"
                checked={!off.has(c.id)}
                onChange={(e) =>
                  setOff((x) => {
                    const n = new Set(x);
                    if (e.target.checked) n.delete(c.id);
                    else n.add(c.id);
                    return n;
                  })
                }
              />
            </label>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
