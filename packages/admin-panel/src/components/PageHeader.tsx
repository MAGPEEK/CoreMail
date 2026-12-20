import type { ReactNode } from 'react';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';

/**
 * The one content container of every BCP page, dashboard included (10.12; 10.13:
 * full width next to the sidebar, about 80 % of it on large screens ≥ 1536 px).
 * Narrow forms keep their own inner max widths; cards follow the page width.
 */
export const PAGE_CLASS = 'p-6 mx-auto w-full max-w-[max(80%,72rem)]';

interface PageHeaderProps {
  /** The page's sidebar label key (lib/navMap.ts) — the title is the sidebar name. */
  titleKey: TranslationKey;
  /** One sentence on what the page is for. */
  description?: ReactNode;
  /** At most one primary action on the right. */
  action?: ReactNode;
}

/**
 * 10.12: the one page header of the BCP — h1 (text-xl, no icon), one sentence of
 * description, at most one primary action on the right.
 */
export function PageHeader({ titleKey, description, action }: PageHeaderProps) {
  const t = useT();
  return (
    <header className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight leading-tight text-fg">{t(titleKey)}</h1>
        {description && <p className="mt-1 text-sm text-fg-muted">{description}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </header>
  );
}
