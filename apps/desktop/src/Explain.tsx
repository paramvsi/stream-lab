import { CHAPTERS, termById } from '@sl/course';
import { Button, Drawer } from '@sl/ui';
import { Lightbulb } from 'lucide-react';
import { useRef, useState } from 'react';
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
  // It belongs to this opening of the drawer: closing clears it, and an answer that comes after a close is dropped.
  // The banner (and its focused Try again) stays while a retry runs; on success focus goes to the link.
  const [linkError, setLinkError] = useState<AppError | null>(null);
  const opening = useRef(0);
  const link = useRef<HTMLAnchorElement>(null);
  const change = (o: boolean) => {
    if (!o) {
      opening.current++;
      setLinkError(null);
    }
    setOpen(o);
  };
  function openDocs(url: string) {
    const mine = opening.current;
    openExternal(url).then(
      () => {
        if (mine !== opening.current) return;
        setLinkError((was) => {
          if (was) requestAnimationFrame(() => link.current?.focus());
          return null;
        });
      },
      (e: unknown) => {
        if (mine !== opening.current) return;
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
            <ErrorBanner
              error={linkError}
              handles={new Set(['Try again'])}
              onAction={() => openDocs(String(linkError.params.url))}
            />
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
