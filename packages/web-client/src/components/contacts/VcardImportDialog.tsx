/** "In Kontakte übernehmen": what a .vcf holds, then import it. The server reads the file (POST /contacts/import). */
import { useId } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Modal } from '../Modal.js';
import { api, apiFetch, fetchBlob } from '../../api/client.js';
import { apiErrorFromBody, toastError } from '../../lib/errors.js';
import { vcardImportMessage, type VcardImportResult, type VcardPreview, type VcardPreviewResponse } from '../../lib/vcardFile.js';
import { fmt, useT } from '../../i18n/useT.js';

export type VcardSource =
  | { kind: 'attachment'; attachmentId: string }
  /** attachment of a decrypted message: fetched and uploaded like a file */
  | { kind: 'part'; path: string }
  | { kind: 'files'; files: File[] };

async function post<T>(path: string, source: VcardSource): Promise<T> {
  if (source.kind === 'attachment') return api.post<T>(path, { attachmentId: source.attachmentId });
  const blobs = source.kind === 'part' ? [await fetchBlob(source.path)] : source.files;
  const form = new FormData();
  // a .vcf may hold any number of cards: several files are sent as one
  form.append('file', new File(blobs.flatMap((b) => [b, '\r\n']), 'import.vcf', { type: 'text/vcard' }));
  const res = await apiFetch(path, { method: 'POST', body: form });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw apiErrorFromBody(body, res.status);
  return body as T;
}

const sourceKey = (s: VcardSource) => (s.kind === 'attachment' ? [s.attachmentId] : s.kind === 'part' ? [s.path]
  : s.files.flatMap((f) => [f.name, f.size, f.lastModified]));

function CardLines({ card }: { card: VcardPreview }) {
  const t = useT();
  return (
    <>
      <p className="font-medium break-words">
        {card.name}{card.duplicate && <span className="ml-2 text-xs font-normal text-fg-subtle">{t('vcf_exists')}</span>}
      </p>
      {[card.company, card.emails.join(', '), card.phones.join(', ')].filter(Boolean).map((line, i) => (
        <p key={i} className="text-xs text-fg-muted break-words">{line}</p>
      ))}
    </>
  );
}

export function VcardImportDialog({ source, onClose }: { source: VcardSource; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const titleId = useId();
  const preview = useQuery({
    queryKey: ['vcard-preview', source.kind, ...sourceKey(source)],
    queryFn: () => post<VcardPreviewResponse>('/contacts/import/preview', source),
    retry: false,
    gcTime: 0,
    meta: { silentError: true }, // shown in the dialog
  });
  const run = useMutation({
    mutationFn: (duplicates: 'update' | 'create') => post<VcardImportResult>(`/contacts/import?duplicates=${duplicates}`, source),
    onSuccess: (r) => {
      const m = vcardImportMessage(r, t);
      if (m.ok) toast.success(m.text); else toast.error(m.text, { duration: 8000 });
      void qc.invalidateQueries({ queryKey: ['contacts'] });
      onClose();
    },
    onError: toastError,
  });
  const cards = preview.data?.cards ?? [];
  const known = cards.filter((c) => c.duplicate).length;
  const left = [
    ...(preview.data?.unreadable ? [fmt(t('vcf_unreadable'), { n: preview.data.unreadable })] : []),
    ...(preview.data?.groups ? [fmt(t('vcf_groups'), { n: preview.data.groups })] : []),
  ];

  return (
    <Modal onClose={onClose} labelledBy={titleId} overlayClassName="fixed inset-0 z-[200] flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface text-fg rounded-xl border border-line shadow-2xl w-[28rem] max-w-full max-h-full flex flex-col p-5 text-sm">
      <h2 id={titleId} className="text-base font-semibold mb-3">
        {cards.length > 1 ? fmt(t('vcf_title_many'), { n: cards.length }) : t('vcf_import')}
      </h2>
      {preview.isPending && <p role="status">{t('state_loading')}</p>}
      {preview.isError && <p role="alert">{(preview.error as Error).message}</p>}
      {cards.length === 1 && <CardLines card={cards[0]!} />}
      {cards.length > 1 && (
        <ul tabIndex={0} aria-labelledby={titleId} className="min-h-0 overflow-y-auto border border-line rounded-lg divide-y divide-line">
          {cards.map((c, i) => <li key={i} className="px-3 py-2"><CardLines card={c} /></li>)}
        </ul>
      )}
      {known > 0 && cards.length > 1 && <p className="mt-3">{fmt(t('vcf_known'), { n: known })}</p>}
      {known > 0 && <p className="mt-1 text-xs text-fg-muted">{t('vcf_update_hint')}</p>}
      {left.length > 0 && <p className="mt-3 text-xs text-fg-muted">{left.join(', ')}</p>}
      <div className="flex flex-wrap justify-end gap-2 mt-5 shrink-0">
        <button type="button" className="btn-secondary" onClick={onClose}>{t('cancel')}</button>
        {known > 0 && (
          <button type="button" className="btn-secondary" disabled={run.isPending} onClick={() => run.mutate('create')}>{t('vcf_create_anyway')}</button>
        )}
        {cards.length > 0 && (
          <button type="button" className="btn-primary" disabled={run.isPending} onClick={() => run.mutate('update')}>
            {t(known > 0 ? 'vcf_update' : cards.length > 1 ? 'vcf_take_all' : 'vcf_take')}
          </button>
        )}
      </div>
    </Modal>
  );
}
