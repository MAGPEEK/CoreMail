/**
 * Content of the settings tab "Schutz" (title: bpr_title, subtitle: bpr_subtitle): the state of the
 * backup encryption. Everything shown comes from the backup-service.
 */
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, CheckCircle2, Copy, KeyRound, MinusCircle, XCircle } from 'lucide-react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/useT.js';
import { fill, type Tone } from '../../lib/backupOverview.js';
import { encryptedPercent, encryptionView, type EncryptionState } from '../../lib/backupProtection.js';
import { copyToClipboard } from '../../utils/clipboard.js';
import { BACKUPS_KEY, LoadError, Notice, useFmt } from './shared.js';

const PILL: Partial<Record<Tone, { className: string; icon: typeof CheckCircle2 }>> = {
  ok: { className: 'badge-green', icon: CheckCircle2 },
  warn: { className: 'badge-yellow', icon: AlertCircle },
  error: { className: 'badge-red', icon: XCircle },
  muted: { className: 'badge-gray', icon: MinusCircle },
};

/** State word with an icon: never told by colour alone. */
function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  const { className, icon: Icon } = PILL[tone] ?? PILL.muted!;
  return <span className={`gap-1 whitespace-nowrap rounded-full ${className}`}><Icon size={14} aria-hidden="true" />{children}</span>;
}

function IconBox({ children }: { children: ReactNode }) {
  return <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-line bg-surface-2 text-fg-muted">{children}</span>;
}

// ─── Encryption ─────────────────────────────────────────────────────────────

function KeyIdChip({ id }: { id: string }) {
  const t = useT();
  const [said, setSaid] = useState('');
  const copy = () => copyToClipboard(id).then(() => setSaid(t('bpr_enc_key_id_copied')), () => setSaid(t('bpr_enc_key_id_copy_failed')));
  return (
    <li className="badge-gray gap-1.5">
      <span>{t('bpr_enc_key_id')}:</span>
      {/* short form as a label; the copy button gives the whole id */}
      <code className="font-mono text-fg">{id.slice(0, 8)}</code>
      <button type="button" className="btn-icon p-0.5" onClick={() => void copy()} title={t('bpr_enc_key_id_copy')} aria-label={t('bpr_enc_key_id_copy')}>
        <Copy size={14} aria-hidden="true" />
      </button>
      {/* announced on every copy, also the second one */}
      <span role="status" className={said ? 'text-fg' : 'sr-only'}>{said}</span>
    </li>
  );
}

export function ProtectionTab() {
  const t = useT();
  const fmt = useFmt();
  // the state of the key, never the key itself
  const { data, isError, refetch } = useQuery<EncryptionState>({
    queryKey: [BACKUPS_KEY, 'encryption'], queryFn: () => api.get<EncryptionState>('/admin/backups/encryption'), staleTime: 5 * 60_000, meta: { silentError: true },
  });
  if (!data) return isError ? <LoadError onRetry={() => void refetch()} /> : <p role="status" className="text-sm text-fg-muted">{t('bkp_loading')}</p>;
  const view = encryptionView(data);
  const pct = encryptedPercent(data.stored);
  return (
    <section aria-labelledby="bpr-enc" className="card space-y-4 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="bpr-enc" className="text-base font-medium text-fg">{t('bkp_enc_title')}</h3>
        <Pill tone={view.tone}>{t(view.pill)}</Pill>
      </div>
      <div className="flex items-start gap-3">
        <IconBox><KeyRound size={18} aria-hidden="true" /></IconBox>
        <div className="min-w-0">
          <p className="font-medium text-fg">{t('bpr_enc_heading')}</p>
          <p className="text-fg-muted">{t(view.text)}</p>
        </div>
      </div>
      {view.state === 'off' ? (
        <Notice tone="error">{t('bpr_enc_error')} <span className="break-words">{data.error}</span></Notice>
      ) : (
        <>
          <ul className="flex flex-wrap items-center gap-2">
            {data.cipher && <li className="badge-green" title={t('bpr_enc_cipher')}><span className="sr-only">{t('bpr_enc_cipher')}: </span>{data.cipher}</li>}
            {view.source && <li className="badge-gray" title={t('bpr_enc_source')}><span className="sr-only">{t('bpr_enc_source')}: </span>{t(view.source)}</li>}
            {data.keyId && <KeyIdChip id={data.keyId} />}
          </ul>
          {data.keyId && <p className="text-fg-muted">{t('bpr_enc_key_id_hint')}</p>}
          {view.advice && (
            <div role="note" className={`flex items-start gap-2 rounded border px-3 py-2 ${view.state === 'own' ? 'border-line bg-surface-2 text-fg' : 'border-warning-line bg-warning-bg text-warning-fg'}`}>
              <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warning-fg" aria-hidden="true" />
              <p><strong className="font-semibold">{t('bpr_enc_advice_label')}</strong> {t(view.advice)}</p>
            </div>
          )}
        </>
      )}
      {pct !== null && data.stored && (
        <p className="text-fg-muted">
          <strong className="font-semibold text-fg">{t('bpr_enc_share_label')}</strong>{' '}
          {data.stored.unencrypted === 0 ? fill(t('bpr_enc_share_all'), { total: data.stored.total })
            : fill(t('bpr_enc_share_some'), { pct, n: data.stored.unencrypted, total: data.stored.total, date: fmt.date(data.stored.newestUnencryptedAt) })}
        </p>
      )}
    </section>
  );
}
