import type { TocEntry } from '../../lib/noteText.js';
import { useT } from '../../i18n/useT.js';

/** Contents column next to the editor: h1-h3 of the note, a click scrolls to the heading. */
export function NoteToc({ entries, onGo }: { entries: readonly TocEntry[]; onGo: (pos: number) => void }) {
  const t = useT();
  return (
    <nav aria-label={t('nt_toc')} className="hidden md:block w-[140px] shrink-0 sticky top-4 self-start max-h-[70vh] overflow-y-auto py-4 pr-2">
      <p className="text-sm font-semibold text-fg-muted mb-2">{t('nt_toc')}</p>
      <ul className="flex flex-col gap-1">
        {entries.map((e) => (
          <li key={e.pos} style={{ paddingLeft: (e.level - 1) * 10 }}>
            <button type="button" onClick={() => onGo(e.pos)}
              title={e.text} className="w-full text-left text-sm leading-5 text-fg-subtle hover:text-fg truncate rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg">{e.text}</button>
          </li>
        ))}
      </ul>
    </nav>
  );
}
