/**
 * 9.4: Settings → Lesen → "Externe Bilder": the senders (address or @domain)
 * whose external images the webmail loads without asking, stored server-side
 * (/api/v1/user/trusted-senders). Shows the administrator's mode for external
 * images; with "always block" the list has no effect.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { api } from '../../api/client.js';
import { toastError } from '../../lib/errors.js';
import { useWebmailFeatures } from '../../hooks/useWebmailFeatures.js';
import type { ExternalImageMode } from '../../lib/webmailFeatures.js';
import { Group } from './controls.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

const MODE_TEXT: Record<ExternalImageMode, TranslationKey> = {
  ask: 'stg_img_ask',
  contacts: 'stg_img_contacts',
  block: 'stg_img_block',
};

export function TrustedSendersSettings() {
  const t = useT();
  const qc = useQueryClient();
  const mode = useWebmailFeatures().content.externalImages;
  const [draft, setDraft] = useState('');
  const { data } = useQuery({
    queryKey: ['trusted-senders'],
    queryFn: () => api.get<{ senders: string[] }>('/user/trusted-senders'),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['trusted-senders'] });
  const add = useMutation({
    mutationFn: (sender: string) => api.post('/user/trusted-senders', { sender }),
    onSuccess: () => { setDraft(''); void refresh(); },
    onError: toastError,
  });
  const remove = useMutation({
    mutationFn: (sender: string) => api.delete(`/user/trusted-senders/${encodeURIComponent(sender)}`),
    onSuccess: () => { void refresh(); },
    onError: toastError,
  });
  const senders = data?.senders ?? [];

  return (
    <Group title={t('stg_ext_images')}>
      <p className="text-xs text-fg-subtle">{t(MODE_TEXT[mode])}</p>
      <form
        className="flex gap-2"
        onSubmit={(e) => { e.preventDefault(); if (draft.trim()) add.mutate(draft.trim()); }}
      >
        <label htmlFor="trusted-sender-input" className="sr-only">{t('stg_sender_or_domain')}</label>
        <input
          id="trusted-sender-input"
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t('stg_sender_placeholder')}
          className="flex-1 px-3 py-1.5 text-sm border border-line rounded bg-surface text-fg"
        />
        <button type="submit" disabled={!draft.trim() || add.isPending}
          className="btn-primary">
          {t('stg_add')}
        </button>
      </form>
      {senders.length === 0
        ? <p className="text-xs text-fg-subtle">{t('stg_no_trusted')}</p>
        : (
          <ul className="divide-y divide-line border border-line rounded">
            {senders.map((s) => (
              <li key={s} className="flex items-center justify-between px-3 py-1.5 text-sm text-fg">
                <span className="truncate" title={s}>{s}</span>
                <button type="button" onClick={() => remove.mutate(s)} aria-label={fmt(t('stg_remove_item'), { name: s })}
                  className="text-fg-subtle hover:text-danger-fg">
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        )}
    </Group>
  );
}
