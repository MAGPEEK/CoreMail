/**
 * 12.8: look at a contact's certificate before accepting it for encryption
 * (docs/plans/smime-security.md 3.2 / 3.3). All certificate texts come from
 * outside and are shown cleaned; the raw values are only sent back.
 */
import { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Modal } from '../Modal.js';
import { api, apiFetch, fetchBlob } from '../../api/client.js';
import { apiErrorFromBody, toastError, ApiError } from '../../lib/errors.js';
import { groupFingerprint, preselect, type CertCandidate } from '../../lib/smime.js';
import { clean } from '../../lib/smimeLine.js';
import { isValidAddress } from '../../lib/recipients.js';
import { useRegional } from '../../store/preferences.js';
import { formatDate } from '../../lib/regionalFormat.js';
import { fmt, useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';

export type CertSource =
  | { kind: 'message'; messageId: string; fingerprint?: string | undefined; address?: string | null | undefined }
  | { kind: 'attachment'; attachmentId: string }
  /** attachment of a decrypted message: fetched and uploaded like a file */
  | { kind: 'part'; path: string; filename: string }
  | { kind: 'file'; file: File };

const PROBLEM_KEY: Record<string, TranslationKey> = {
  expired: 'smx_cert_problem_expired', 'not-yet-valid': 'smx_cert_problem_early',
  'sign-only': 'smx_cert_problem_sign_only', 'not-for-email': 'smx_cert_problem_email',
};

async function post<T>(path: string, source: CertSource, fields: Record<string, string> = {}): Promise<T> {
  if (source.kind === 'message') return api.post<T>(path, { messageId: source.messageId, ...fields });
  if (source.kind === 'attachment') return api.post<T>(path, { attachmentId: source.attachmentId, ...fields });
  const file = source.kind === 'file' ? source.file : new File([await fetchBlob(source.path)], source.filename);
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', file);
  const res = await apiFetch(path, { method: 'POST', body: form });
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) throw apiErrorFromBody(body, res.status);
  return body as T;
}

const sourceKey = (s: CertSource) => (s.kind === 'file' ? [s.file.name, s.file.size, s.file.lastModified]
  : s.kind === 'message' ? [s.messageId] : s.kind === 'attachment' ? [s.attachmentId] : [s.path]);

export function ContactCertDialog({ source, onClose }: { source: CertSource; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const regional = useRegional();
  const titleId = useId();
  const [chosenIndex, setIndex] = useState<number>();
  const [chosenAddress, setChosenAddress] = useState<string>();
  const inspect = useQuery({
    queryKey: ['smime-inspect', source.kind, ...sourceKey(source)],
    queryFn: () => post<{ candidates: CertCandidate[] }>('/smime/contacts/inspect', source),
    retry: false,
    gcTime: 0,
  });
  const list = inspect.data?.candidates ?? [];
  const start = preselect(list, source.kind === 'message' ? source.fingerprint : undefined, source.kind === 'message' ? source.address : undefined);
  const index = chosenIndex ?? start.index;
  const cert = list[index];
  const address = (chosenAddress ?? (index === start.index ? start.address : undefined) ?? cert?.addresses[0] ?? '').trim();
  const fingerprint = groupFingerprint(cert?.fingerprint ?? '');
  const already = !!cert?.current && cert.current.fingerprint === cert.fingerprint;
  const accept = useMutation({
    mutationFn: () => post('/smime/contacts', source, { fingerprint: cert!.fingerprint, address }),
    onSuccess: () => {
      toast.success(t('smx_cert_saved'));
      for (const key of ['message', 'smime-contacts', 'smime-recipients']) void qc.invalidateQueries({ queryKey: [key] });
      onClose();
    },
    onError: (err) => {
      const code = err instanceof ApiError ? err.code : undefined;
      if (code === 'FINGERPRINT_MISMATCH') { toast.error(t('smx_cert_mismatch_fp')); void inspect.refetch(); return; }
      if (code === 'ADDRESS_MISMATCH') { toast.error(t('smx_cert_mismatch_address')); return; }
      if (code === 'CERT_NOT_USABLE') { toast.error(t('smx_cert_problem_other')); return; }
      toastError(err);
    },
  });

  const row = (label: TranslationKey, value: string) => (
    <>
      <dt className="text-fg-muted">{t(label)}</dt>
      <dd className="break-words min-w-0 mb-1.5">{value}</dd>
    </>
  );
  const date = (iso: string) => (Number.isNaN(Date.parse(iso)) ? '' : formatDate(new Date(iso), regional));

  return (
    <Modal onClose={onClose} labelledBy={titleId} overlayClassName="fixed inset-0 z-[200] flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface text-fg rounded-xl border border-line shadow-2xl w-[32rem] max-w-full max-h-full overflow-y-auto p-5 text-sm">
      <h2 id={titleId} className="text-base font-semibold mb-3">{t('smx_cert_title')}</h2>
      {inspect.isPending && <p role="status">{t('state_loading')}</p>}
      {(inspect.isError || (inspect.data && list.length === 0)) && (
        <p role="alert">{!inspect.isError || (inspect.error instanceof ApiError && inspect.error.code === 'NO_CERTIFICATE')
          ? t('smx_cert_none') : (inspect.error as Error).message}</p>
      )}
      {list.length > 1 && (
        <label className="block mb-3">
          <span className="text-fg-muted">{t('smx_cert_choose')}</span>
          <select className="input mt-1" value={index} onChange={(e) => { setIndex(Number(e.target.value)); setChosenAddress(undefined); }}>
            {list.map((c, i) => <option key={`${c.fingerprint}-${i}`} value={i}>{`${i + 1}: ${clean(c.addresses[0]) ?? clean(c.subjectName) ?? ''}`}</option>)}
          </select>
        </label>
      )}
      {cert && (
        <>
          <dl>
            {cert.addresses.length === 1 && row('smx_cert_address', clean(cert.addresses[0]) ?? '')}
            {cert.addresses.length > 1 && (
              <>
                <dt className="text-fg-muted">{t('smx_cert_address')}</dt>
                <dd className="mb-1.5">
                  <select className="input" aria-label={t('smx_cert_address')} value={address} onChange={(e) => setChosenAddress(e.target.value)}>
                    {cert.addresses.map((a) => <option key={a} value={a}>{clean(a)}</option>)}
                  </select>
                </dd>
              </>
            )}
            {cert.addresses.length === 0 && (
              <>
                <dt className="text-fg-muted">{t('smx_cert_address')}</dt>
                <dd className="mb-1.5">
                  <p>{t('smx_cert_no_address')}</p>
                  <input type="email" className="input mt-1" aria-label={t('smx_cert_address')} value={chosenAddress ?? ''}
                    onChange={(e) => setChosenAddress(e.target.value)} />
                </dd>
              </>
            )}
            {row('smx_cert_name', clean(cert.subjectName, 128) ?? '')}
            {row('smx_cert_issuer', `${clean(cert.issuerName, 128) ?? ''}${cert.selfSigned ? ` (${t('smx_cert_self_signed')})` : ''}`)}
            {row('smx_cert_valid', fmt(t('smx_cert_valid_range'), { from: date(cert.notBefore), to: date(cert.notAfter) }))}
            <dt className="text-fg-muted">{t('smx_cert_fingerprint')}</dt>
            <dd className="font-mono text-xs mb-1.5">{fingerprint}</dd>
            {cert.current && !already && (
              <>
                <dt className="text-fg-muted">{t('smx_cert_previous')}</dt>
                <dd className="font-mono text-xs mb-1.5">{groupFingerprint(cert.current.fingerprint)}</dd>
              </>
            )}
          </dl>
          {cert.problem ? <p role="alert" className="mt-2">{t(PROBLEM_KEY[cert.problem] ?? 'smx_cert_problem_other')}</p>
            : already ? <p className="mt-2">{t('smx_cert_already')}</p>
              : <p className="mt-2">{fmt(t('smx_cert_warning'), { address: clean(address) ?? '…' })}</p>}
        </>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onClose} className="btn-secondary">{t('cancel')}</button>
        {cert && !cert.problem && !already && (
          <button type="button" className="btn-primary" disabled={!fingerprint || !isValidAddress(address) || accept.isPending}
            onClick={() => accept.mutate()}>
            {t('smx_cert_accept')}
          </button>
        )}
      </div>
    </Modal>
  );
}
