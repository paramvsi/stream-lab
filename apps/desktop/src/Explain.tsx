import { CHAPTERS, termById } from '@sl/course';
import { Button, Drawer } from '@sl/ui';
import { Lightbulb } from 'lucide-react';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { AppError, ErrorBanner } from '@sl/errors';
import { inTauri, openExternal } from './tauri';

/**
 * JOB-10 / board D08f: "Explain" on a warning signal. A drawer with the course's own words for the concept
 * (packages/course glossary: never new copy), the chapter that teaches it when the course has one, and the Flink
 * docs page.
 * `tries`: D08f's "What to try" (ruled 2026-11-18: short hints from the Flink docs, worded by the caller).
 * ponytail: the chapter link opens nothing yet (the site's address is not decided): it names the chapter.
 * The docs link: target=_blank in a browser; in the shell, the opener plugin (a WebView does not open it), and a
 * failure is LINK-OPEN-FAILED in the drawer, with Try again.
 */
export function Explain({ term: id, label, tries = [] }: { term: string; label: string; tries?: string[] }) {
  const [open, setOpen] = useState(false);
  // LINK-OPEN-FAILED shows in the drawer: the modal hides everything outside it (toasts too) from screen readers.
  // Only the latest attempt counts (Try again and a click can overlap), and none after a close (it belongs to that
  // opening). The banner (and its focused Try again) stays while a retry runs; on success, focus goes to the link
  // only if it would be lost with the banner, never taken from where the user moved it.
  const [linkError, setLinkError] = useState<AppError | null>(null);
  const attempt = useRef(0);
  const link = useRef<HTMLAnchorElement>(null);
  const banner = useRef<HTMLDivElement>(null);
  const change = (o: boolean) => {
    if (!o) {
      attempt.current++;
      setLinkError(null);
    }
    setOpen(o);
  };
  function openDocs(url: string) {
    const mine = ++attempt.current;
    openExternal(url).then(
      () => {
        if (mine !== attempt.current) return;
        // Decided before the banner goes (a later check races React's render): focus in the banner, on the
        // drawer or on the page is lost with it; anywhere else the user put it, it stays.
        const a = document.activeElement;
        const lost =
          !a || a === document.body || a.getAttribute('role') === 'dialog' || !!banner.current?.contains(a);
        flushSync(() => setLinkError(null));
        if (lost) link.current?.focus();
      },
      (e: unknown) => {
        if (mine !== attempt.current) return;
        setLinkError(e instanceof AppError ? e : new AppError('LINK-OPEN-FAILED', { url }, e));
      },
    );
  }
  const term = termById(id);
  if (!term) return null;
  const chapter = term.chapter ? CHAPTERS.find((c) => c.id === term.chapter) : undefined;
  return (
    <>
      <Button size="sm" icon={<Lightbulb size={16} aria-hidden="true" />} onClick={() => setOpen(true)}>
        {label}
      </Button>
      <Drawer open={open} onOpenChange={change} title={term.name}>
        <div className="flex flex-col gap-3 text-[14px]">
          <p className="m-0 text-[12px] font-semibold tracking-wide text-muted uppercase">
            Concept · from the course
          </p>
          <p className="m-0">{term.body}</p>
          {tries.length > 0 && (
            <>
              <h3 className="m-0 mt-2 text-[14px] font-semibold">What to try</h3>
              <ul className="m-0 flex list-disc flex-col gap-1 pl-5">
                {tries.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            </>
          )}
          {chapter && <p className="m-0 text-muted">In the course: {chapter.title}</p>}
          {linkError && (
            <div ref={banner}>
              <ErrorBanner
                error={linkError}
                handles={new Set(['Try again'])}
                onAction={() => openDocs(String(linkError.params.url))}
              />
            </div>
          )}
          <a
            ref={link}
            href={term.docs}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (!inTauri()) return;
              e.preventDefault();
              openDocs(term.docs);
            }}
            className="sl-focus w-fit text-rose-700 underline"
          >
            Flink docs: {term.name}
          </a>
        </div>
      </Drawer>
    </>
  );
}
