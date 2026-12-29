/**
 * SSL/TLS certificate management
 *
 * Lists all certificates grouped by domain (lib/certGroups.ts), allows:
 * - Requesting Let's Encrypt (ACME HTTP-01)
 * - Uploading your own certificate (PEM)
 * - Generating a self-signed certificate
 * - Renewing / deleting certificates
 * - 10.9: four switches per certificate — SMTP, IMAP, POP3, HTTPS (one
 *   certificate per protocol; lib/mailProtocols.ts)
 * - 10.12: the status messages above the list sit in one banner (CertStatusBanner); a running issuance has its own box.
 *   With nothing to report there is only one quiet HTTPS line
 */
import { useEffect, useId, useState } from 'react';
import { Modal as AccessibleModal } from '../components/Modal.js';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import {
  ShieldCheck, Plus, RefreshCw,
  ChevronDown, ChevronRight, X, Loader2, AlertCircle,
  CheckCircle2, AlertTriangle, XCircle, ListChecks, MoreHorizontal,
} from 'lucide-react';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { LoadError } from './backups/shared.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { Can } from '../components/Can.js';
import { ActionMenu } from '../components/ActionMenu.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import {
  acmeErrorHint, canStartAcme, CHECK_LABELS, parseDomainList,
  type CertStatus, type CheckStatus, type PreflightCheck, type PreflightReport,
} from '../lib/certStatus.js';
import {
  evidenceText, hintEvidence, joinList, providedByText, renderProxyHint, renderProxyHints, type FrontInfo, type HttpsProvidedBy, type Translate,
} from '../lib/proxyHints.js';
import { useLanguageStore } from '../store/language.js';
import type { TranslationKey } from '../i18n/translations.js';
import {
  CertServiceFacts, CertServiceLine, HttpsBannerItems, HttpsQuietLine, PartialCoverageInfo, ServedCertWarning, useCertProtocolMutation,
  useCertSniMutation, useRecheckServedSoon, useServedCertWarns,
  CertWarningSign,
} from '../components/ServedCert.js';
import { certState, groupCerts, type CertGroup, type CertState } from '../lib/certGroups.js';
import type { AcmePrefill } from '../lib/servedCert.js';
import { Toggle } from '../components/Toggle.js';
import {
  CERT_PROTOCOLS, isCertUsable, isStagingCert, MAIL_PROTOCOLS, PROTOCOL_PURPOSE, protocolBody, protocolHolder, protocolLabel,
  protocolsOf, protocolSwitchesLocked, sniOf, sniPreselect, takenFrom, toggleProtocol, type CertProtocol,
} from '../lib/mailProtocols.js';
import { NumberInput } from '../components/NumberInput.js';

// ── Types ─────────────────────────────────────────────────────────────────────

type CertType   = 'LETSENCRYPT' | 'CUSTOM' | 'SELF_SIGNED';

interface Certificate {
  id:               string;
  name:             string;
  domains:          string[];
  services:         string[];
  type:             CertType;
  status:           CertStatus;
  issuedAt:         string | null;
  expiresAt:        string | null;
  autoRenew:        boolean;
  isActiveHttps:    boolean;
  isActiveProtocol: boolean;
  /** 10.9: SMTP/IMAP/POP3/HTTPS the certificate serves (or waits for while pending) */
  protocols?:       string[];
  /** 10.9.9: the protocols that serve the certificate when a client asks for one of its names */
  sniProtocols?:    string[];
  acmeEmail:        string | null;
  /** Let's Encrypt staging environment (test certificate, not trusted by browsers) */
  acmeStaging?:     boolean;
  lastError:        string | null;
  /** Classified failure (connection, dns, caa, rate-limited, timeout, …) */
  lastErrorCode?:   string | null;
  createdAt:        string;
  updatedAt?:       string;
  /** 10.9: only on the row holding HTTPS — what stands in front of CoreMail (lib/proxyHints.ts) */
  front?:           FrontInfo | null;
  /** Domains of the names (Public Suffix List), the first name's first — the list groups by it. */
  groupDomains:     string[];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function daysUntil(dateStr: string | null): number | null {
  if (!dateStr) return null;
  return Math.floor((new Date(dateStr).getTime() - Date.now()) / 86_400_000);
}

/** Fills {name}-style placeholders of a translated text. */
const fill = (text: string, vars: Record<string, string>) => text.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);

/** A "{list} wird / werden …" text: the _one or _many form, the protocols joined in the UI language. */
function listText(t: Translate, key: string, list: readonly string[], vars: Record<string, string> = {}): string {
  return fill(t(`${key}_${list.length === 1 ? 'one' : 'many'}`), { ...vars, list: joinList(list, t) });
}

// 10.9: isCertUsable / isStagingCert / protocolSwitchesLocked live in lib/mailProtocols.ts

/** Why switches are locked / what happens with a pending certificate (module level, not inline). */
function ProtocolStateHint({ cert, staging = !!cert.acmeStaging }: { cert: Certificate; staging?: boolean }) {
  const t = useT() as Translate;
  const on = protocolsOf(cert);
  let text: string | null = null;
  if (cert.type === 'SELF_SIGNED' && on.length > 0) {
    text = listText(t, 'cox_cert_needs', on);
  } else if (isStagingCert(cert, staging)) {
    text = t('cox_cert_staging_never');
  } else if (cert.status === 'PENDING' && on.length > 0) {
    text = listText(t, 'cox_cert_pending', on);
  }
  return text ? <p className="mt-2 text-xs text-fg-subtle" role="status">{text}</p> : null;
}

function StatusBadge({ status, expiresAt }: { status: CertStatus; expiresAt: string | null }) {
  const t = useT();
  const days = daysUntil(expiresAt);
  const base = 'inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-semibold';
  if (status === 'ACTIVE')   return <span className={`${base} bg-success-bg text-success-fg`}>{t('cox_cert_st_active')}{days !== null ? ` · ${days}d` : ''}</span>;
  if (status === 'EXPIRING') return <span className={`${base} bg-warning-bg text-warning-fg`}>{t('cox_cert_st_expiring')} · {days}d</span>;
  if (status === 'EXPIRED')  return <span className={`${base} bg-danger-bg text-danger-fg`}>{t('cox_cert_st_expired')}</span>;
  if (status === 'PENDING')  return <span className={`${base} bg-info-bg text-info-fg`}><Loader2 size={10} className="animate-spin" /> {t('cox_cert_st_pending')}</span>;
  if (status === 'RENEWING') return <span className={`${base} bg-info-bg text-info-fg`}><Loader2 size={10} className="animate-spin" /> {t('cox_cert_st_renewing')}</span>;
  if (status === 'ERROR')    return <span className={`${base} bg-danger-bg text-danger-fg`}><AlertCircle size={10} /> {t('cox_cert_st_error')}</span>;
  return <span className={`${base} bg-surface-2 text-fg-muted`}>{status}</span>;
}

function TypeBadge({ type, staging }: { type: CertType; staging?: boolean | undefined }) {
  const t = useT();
  const base = 'px-2 py-0.5 rounded text-xs font-medium';
  if (type === 'LETSENCRYPT' && staging) {
    return <span className={`${base} bg-warning-bg text-warning-fg`} title={t('cox_cert_type_staging_title')}>Let's Encrypt · Staging</span>;
  }
  if (type === 'LETSENCRYPT') return <span className={`${base} bg-info-bg text-info-fg`}>Let's Encrypt</span>;
  if (type === 'CUSTOM')      return <span className={`${base} bg-info-bg text-info-fg`}>{t('cox_cert_type_custom')}</span>;
  return <span className={`${base} bg-surface-2 text-fg-muted`}>{t('cox_cert_type_self')}</span>;
}

/**
 * 10.9: the four protocol switches — SMTP, IMAP, POP3, HTTPS, each on its own
 * (lib/mailProtocols.ts). Names the certificate that holds a switched-on
 * protocol now and loses it on save. `disabled` lists switches that cannot be
 * changed (e.g. mail protocols of a staging certificate).
 */
function ProtocolSwitches({
  on, onChange, allCerts, currentCertId, disabled = [], showTaken = true, busy = false, httpsNote, title,
}: {
  /** Legend; default: "use as the default certificate for" with its explanation */
  title?:         string;
  on:             readonly CertProtocol[];
  onChange:       (next: CertProtocol[], changed: CertProtocol, value: boolean) => void;
  allCerts?:      Certificate[];
  currentCertId?: string; // undefined = new cert
  disabled?:      readonly CertProtocol[];
  showTaken?:     boolean;
  busy?:          boolean;
  /** 10.9: shown under the switches when a proxy provides HTTPS (front.terminated) */
  httpsNote?:     string;
}) {
  const t = useT() as Translate;
  const taken = showTaken ? takenFrom(allCerts, on, currentCertId) : [];
  return (
    <fieldset>
      <legend className="text-sm font-medium text-fg-muted mb-2">{title ?? t('cox_cert_default_legend')}</legend>
      {!title && <p className="-mt-1 mb-2 text-xs text-fg-subtle">{t('cox_cert_default_hint')}</p>}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {CERT_PROTOCOLS.map((p) => (
          <div key={p} className="flex items-center gap-2" title={PROTOCOL_PURPOSE[p]}>
            <Toggle active={on.includes(p)} label={protocolLabel(p)} disabled={busy || disabled.includes(p)}
              onToggle={() => onChange(toggleProtocol(on, p, !on.includes(p)), p, !on.includes(p))} />
            <span className="text-sm font-medium text-fg-muted" aria-hidden="true">{protocolLabel(p)}</span>
          </div>
        ))}
      </div>
      {httpsNote && (
        <p className="mt-2 text-xs text-info-fg bg-info-bg border border-info-line rounded px-2 py-1">{httpsNote}</p>
      )}
      {taken.map(({ holder, protocols }) => (
        <p key={holder} className="mt-2 text-xs text-warning-fg bg-warning-bg border border-warning-line rounded px-2 py-1">
          {listText(t, 'cox_cert_taken', protocols, { holder })}
        </p>
      ))}
    </fieldset>
  );
}

/**
 * 10.9.9: "Ausliefern per Name (SNI)" of the create dialogs — pre-filled from the
 * entered names (sniPreselect) and re-derived while they change, until the admin
 * touches a checkbox.
 */
function useSniSelection(names: readonly string[]) {
  const [manual, setManual] = useState<CertProtocol[] | null>(null);
  return { sni: manual ?? sniPreselect(names), setSni: setManual };
}

function SniCheckboxes({ sni, onChange }: { sni: readonly CertProtocol[]; onChange: (next: CertProtocol[]) => void }) {
  const t = useT();
  return (
    <fieldset>
      <legend className="text-sm font-medium text-fg-muted mb-2">{t('cox_cert_sni_legend')}</legend>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {CERT_PROTOCOLS.map((p) => (
          <label key={p} className="flex items-center gap-2 text-sm text-fg-muted" title={PROTOCOL_PURPOSE[p]}>
            <input type="checkbox" checked={sni.includes(p)} onChange={(e) => onChange(toggleProtocol(sni, p, e.target.checked))} />
            {protocolLabel(p)}
          </label>
        ))}
      </div>
      <p className="mt-1 text-xs text-fg-subtle">{t('cox_cert_sni_hint')}</p>
    </fieldset>
  );
}

// ── Status banner ─────────────────────────────────────────────────────────────

const BANNER_TONE = {
  danger:  'bg-danger-bg border-danger-line text-danger-fg',
  warning: 'bg-warning-bg border-warning-line text-warning-fg',
  info:    'bg-info-bg border-info-line text-info-fg',
  neutral: 'bg-surface border-line text-fg-muted',
} as const;

/**
 * 10.12: one status banner above the list instead of up to four stacked ones — every
 * message (served-certificate warnings, public HTTPS check, HTTPS names, partial
 * coverage, failed certificates) is one list item with its own actions;
 * the banner takes the colour of the most severe message and hides while empty.
 * A running issuance has its own box (AcmeRunningBanner): it concerns only its own names.
 */
function CertStatusBanner({ certs, onRequestBoth }: { certs: Certificate[]; onRequestBoth: (prefill: AcmePrefill) => void }) {
  const t = useT();
  const warns = useServedCertWarns();
  const failed = certs.filter((c) => c.status === 'ERROR');
  const tone = failed.length > 0 ? 'danger' : warns ? 'warning' : 'neutral';
  return (
    <div role={tone === 'danger' || tone === 'warning' ? 'alert' : 'status'}
      className={`hidden has-[li]:block mb-4 px-4 py-3 rounded-xl border text-sm ${BANNER_TONE[tone]}`}>
      <ul className="space-y-3">
        {failed.length > 0 && (
          <li className="flex items-start gap-3">
            <AlertCircle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <p><strong>{t('cox_cert_failed')}</strong> {t('cox_cert_failed_expand')}</p>
              <ul className="list-disc pl-4">
                {failed.map((c) => (
                  <li key={c.id}>
                    <span className="font-medium">{c.name}</span>
                    {acmeErrorHint(c.lastErrorCode) ? <>: {acmeErrorHint(c.lastErrorCode)}</> : null}
                  </li>
                ))}
              </ul>
            </div>
          </li>
        )}
        {/* 9.3: warnings only when a port (w2b: also HTTPS) serves the wrong certificate; the
            per-service status (incl. "HTTPS aktiv") is the chip in the list */}
        <ServedCertWarning bare />
        <HttpsBannerItems />
        <PartialCoverageInfo allCerts={certs} onRequestBoth={onRequestBoth} bare />
      </ul>
    </div>
  );
}

/** The certificates being issued right now, with their names; nothing while none is running. */
function AcmeRunningBanner({ certs }: { certs: Certificate[] }) {
  const t = useT();
  const running = certs.filter((c) => (c.status === 'PENDING' || c.status === 'RENEWING') && !canStartAcme(c));
  if (running.length === 0) return null;
  return (
    <div role="status" className={`mb-4 px-4 py-3 rounded-xl border text-sm flex items-start gap-3 ${BANNER_TONE.info}`}>
      <Loader2 size={16} className="animate-spin shrink-0 mt-0.5" aria-hidden="true" />
      <div className="space-y-1 min-w-0">
        <p><strong>{t('cox_cert_acme_running')}</strong>{' '}
          <span className="font-mono break-words">{[...new Set(running.flatMap((c) => c.domains))].join(', ')}</span></p>
        <p className="text-xs">
          {t('cox_cert_acme_checks')}{' '}
          <code className="font-mono px-1 rounded">/.well-known/acme-challenge/</code>.{' '}
          {t('cox_cert_acme_duration')}
        </p>
      </div>
    </div>
  );
}

// ── Modal types ───────────────────────────────────────────────────────────────

type ModalMode = 'letsencrypt' | 'upload' | 'selfsigned' | null;

// ── Main component ────────────────────────────────────────────────────────────

export function CertificatesPage() {
  const t = useT();
  const qc = useQueryClient();
  const confirm = useConfirm();
  const [modal, setModal] = useState<ModalMode>(null);
  // 10.9.2: "Zertifikat für beide Namen anfordern" opens the Let's Encrypt dialog prefilled
  const [lePrefill, setLePrefill] = useState<AcmePrefill | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [editingCert, setEditingCert] = useState<Certificate | null>(null);
  const [query, setQuery] = useState('');
  // every domain starts closed: its line already tells the state
  const [openDomains, setOpenDomains] = useState<ReadonlySet<string>>(new Set());

  const { data: certs = [], isLoading, isError, refetch } = useQuery<Certificate[]>({
    queryKey: ['admin-certificates'],
    queryFn: () => api.get<Certificate[]>('/admin/certificates'),
    refetchInterval: 10_000,
  });

  const renewMutation = useMutation({
    mutationFn: (id: string) => api.post(`/admin/certificates/${id}/renew`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['admin-certificates'] }); toast.success(t('cox_cert_acme_started')); },
    onError: (err: unknown) => toast.error((err as { message?: string })?.message ?? t('cox_cert_renew_failed')),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/admin/certificates/${id}`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['admin-certificates'] }); toast.success(t('cox_cert_deleted')); },
    onError: (err: Error) => toast.error(err.message || t('cox_cert_delete_failed')),
  });

  async function confirmDelete(cert: Certificate): Promise<void> {
    const activeFor = protocolsOf(cert).filter((p) => p === 'HTTPS' ? cert.isActiveHttps : cert.isActiveProtocol);
    const message = activeFor.length > 0
      ? fill(t('cox_cert_delete_active'), { list: joinList(activeFor, t as Translate) })
      : t('cox_cert_delete_message');
    if (await confirm({ title: fill(t('cox_cert_delete_title'), { name: cert.name }), message, confirmLabel: t('tb_delete') })) {
      deleteMutation.mutate(cert.id);
    }
  }

  const openLetsEncrypt = (prefill: AcmePrefill | null) => { setLePrefill(prefill); setModal('letsencrypt'); };
  // while searching every match shows open; the choice stays as it was
  const toggleDomain = (domain: string) => !searching && setOpenDomains((prev) => {
    const next = new Set(prev);
    if (!next.delete(domain)) next.add(domain);
    return next;
  });
  const searching = query.trim() !== '';
  const groups = groupCerts(certs, query);

  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_certificates" description={t('cox_cert_desc')} action={
        <Can area="servers" access="write">
          <ActionMenu label={t('certg_add')} className="btn-primary flex items-center gap-2" items={[
            { label: "Let's Encrypt", onSelect: () => openLetsEncrypt(null) },
            { label: t('cox_cert_upload'), onSelect: () => setModal('upload') },
            { label: t('cox_cert_type_self'), onSelect: () => setModal('selfsigned') },
          ]}>
            <Plus size={16} aria-hidden="true" /> {t('certg_add')} <ChevronDown size={16} aria-hidden="true" />
          </ActionMenu>
        </Can>
      } />

      <AcmeRunningBanner certs={certs} />
      {isError && <div className="mb-3"><LoadError onRetry={() => { void refetch(); }} /></div>}
      <CertStatusBanner certs={certs} onRequestBoth={openLetsEncrypt} />
      <HttpsQuietLine />

      {certs.length > 0 && (
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)}
          placeholder={t('dt_search')} aria-label={t('dt_search')} className="input mb-3 w-full sm:max-w-xs" />
      )}
      {/* no overflow-hidden: it would clip the row menus */}
      <div className="rounded-xl border border-line bg-surface">
        {isLoading ? (
          <p className="flex justify-center p-8 text-fg-subtle"><Loader2 size={16} className="animate-spin" aria-label={t('dt_loading')} /></p>
        ) : isError && certs.length === 0 ? (
          <p className="p-8 text-center text-fg-subtle">—</p>
        ) : groups.length === 0 ? (
          <p className="flex flex-col items-center gap-2 p-8 text-sm text-fg-subtle">
            <ShieldCheck size={32} className="opacity-30" aria-hidden="true" />
            {t(certs.length === 0 ? 'cox_cert_empty' : 'certg_no_match')}
          </p>
        ) : groups.map((group) => {
          const open = searching || openDomains.has(group.domain);
          return (
            <section key={group.domain}
              className="border-t border-line first:border-t-0 first:[&>h2>button]:rounded-t-xl last:[&>h2>button[aria-expanded=false]]:rounded-b-xl last:[&>ul>li:last-child>div:last-child]:rounded-b-xl">
              <h2>
                <button type="button" aria-expanded={open} onClick={() => toggleDomain(group.domain)}
                  className="flex w-full flex-wrap items-center gap-x-2 px-4 py-3 text-left text-sm outline-none hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-fg">
                  <ChevronRight size={16} aria-hidden="true" className={`text-fg-subtle ${open ? 'rotate-90' : ''}`} />
                  <span className="min-w-0 break-all font-semibold text-fg">{group.domain}</span>
                  <GroupSummary group={group} />
                  {/* what only the rows tell; one sign is enough */}
                  {!open && (
                    <span className="empty:hidden [&>*+*]:hidden">
                      {group.certs.map((cert) => <CertWarningSign key={cert.id} cert={cert} allCerts={certs} />)}
                    </span>
                  )}
                </button>
              </h2>
              {open && (
                <ul>
                  {group.certs.map((cert) => (
                    <CertRow key={cert.id} cert={cert} certs={certs} open={expandedId === cert.id}
                      onToggle={() => setExpandedId(expandedId === cert.id ? null : cert.id)}
                      onOpen={() => setExpandedId(cert.id)}
                      onEdit={() => setEditingCert(cert)}
                      onDelete={() => void confirmDelete(cert)}
                      onRenew={() => renewMutation.mutate(cert.id)}
                      renewing={renewMutation.isPending} />
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>

      {/* Modals — pass certs for exclusivity display */}
      {modal === 'letsencrypt' && <LetsEncryptModal onClose={() => setModal(null)} allCerts={certs} prefill={lePrefill} />}
      {modal === 'upload'      && <UploadModal      onClose={() => setModal(null)} allCerts={certs} />}
      {modal === 'selfsigned'  && <SelfSignedModal  onClose={() => setModal(null)} allCerts={certs} />}
      {editingCert && (
        <EditCertModal
          cert={editingCert}
          allCerts={certs}
          onClose={() => setEditingCert(null)}
        />
      )}
    </div>
  );
}

// ── List ──────────────────────────────────────────────────────────────────────

const STATE_TONE: Record<CertState, string> = {
  failed: 'text-danger-fg', expired: 'text-danger-fg', expiring: 'text-warning-fg', running: 'text-info-fg', ok: 'text-fg-subtle',
};

/** "2 Zertifikate, gültig", or what is wrong. */
function GroupSummary({ group }: { group: CertGroup<Certificate> }) {
  const t = useT();
  const count = (key: string, n: number) => t(`certg_${key}_${n === 1 ? 'one' : 'many'}` as TranslationKey).replace('{n}', String(n));
  return (
    <span className={`ml-auto text-xs ${STATE_TONE[group.state]}`}>
      {group.state === 'ok' ? count('count', group.total) : group.counts.map((c) => count(`n_${c.state}`, c.n)).join(', ')}
    </span>
  );
}

const useLocale = () => (useLanguageStore((s) => s.lang) === 'de' ? 'de-DE' : 'en-GB');

function ExpiryText({ cert }: { cert: Certificate }) {
  const t = useT();
  const locale = useLocale();
  const state = certState(cert);
  const days = daysUntil(cert.expiresAt);
  const date = cert.expiresAt ? new Date(cert.expiresAt).toLocaleDateString(locale) : null;
  const left = date === null || days === null || days < 0 ? date
    : `${date} (${t(days === 1 ? 'certg_days_one' : 'certg_days_many').replace('{n}', String(days))})`;
  const text = state === 'running' ? t('certg_running')
    : state === 'failed' ? [t('certg_failed'), left].filter(Boolean).join(' · ')
    : state === 'expired' || (days !== null && days < 0) ? t('certg_expired_on').replace('{date}', date ?? '–')
    : state === 'expiring' ? [t('certg_expiring'), left].filter(Boolean).join(': ')
    : left ?? '–';
  return <span className={`text-xs tabular-nums ${state === 'ok' ? 'text-fg-muted' : STATE_TONE[state]}`}>{text}</span>;
}

function CertRow({ cert, certs, open, onToggle, onOpen, onEdit, onDelete, onRenew, renewing }: {
  cert: Certificate; certs: Certificate[]; open: boolean; renewing: boolean;
  onToggle: () => void; onOpen: () => void; onEdit: () => void; onDelete: () => void; onRenew: () => void;
}) {
  const t = useT();
  const sameName = cert.domains.length === 1 && cert.domains[0] === cert.name;
  const items = [
    ...(cert.type === 'LETSENCRYPT'
      ? [{ label: t(certState(cert) === 'failed' ? 'cox_cert_retry' : 'certg_renew'), onSelect: onRenew, disabled: !canStartAcme(cert) || renewing }] : []),
    { label: t('tb_edit'), onSelect: onEdit },
    { label: t('tb_delete'), onSelect: onDelete, danger: true },
  ];
  return (
    <li className="border-t border-line">
      <div
        onClick={(e) => { if (!(e.target as HTMLElement).closest('button')) onToggle(); }}
        className={`grid cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-2 pl-10 pr-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1.5fr)_minmax(0,1.5fr)_2rem] ${open ? 'bg-surface-2' : 'hover:bg-surface-2'}`}>
        <div className="min-w-0">
          <button type="button" aria-expanded={open} onClick={onToggle}
            className="max-w-full break-all rounded text-left text-sm font-medium text-fg outline-none focus-visible:ring-2 focus-visible:ring-accent-fg">
            {cert.name}
          </button>
          {!sameName && (
            <p className="break-all text-xs text-fg-subtle">
              {cert.domains.slice(0, 2).join(', ')}{cert.domains.length > 2 ? ` +${cert.domains.length - 2}` : ''}
            </p>
          )}
          {cert.groupDomains.length > 1 && (
            <p className="text-xs text-fg-subtle">{t('certg_also').replace('{list}', cert.groupDomains.slice(1).join(', '))}</p>
          )}
        </div>
        <div className="col-start-1 md:col-start-2 md:row-start-1">
          <CertServiceLine cert={cert} allCerts={certs} onDetails={onOpen} />
        </div>
        <div className="col-start-1 md:col-start-3 md:row-start-1"><ExpiryText cert={cert} /></div>
        <div className="col-start-2 row-start-1 md:col-start-4">
          <Can area="servers" access="write">
            <ActionMenu label={t('certg_actions').replace('{name}', cert.name)} items={items}
              className="rounded p-2 text-fg-subtle outline-none hover:bg-surface-3 hover:text-fg focus-visible:ring-2 focus-visible:ring-accent-fg">
              <MoreHorizontal size={16} aria-hidden="true" />
            </ActionMenu>
          </Can>
        </div>
      </div>
      {open && <CertDetails cert={cert} certs={certs} onRenew={onRenew} renewing={renewing} />}
    </li>
  );
}

function CertDetails({ cert, certs, onRenew, renewing }: {
  cert: Certificate; certs: Certificate[]; onRenew: () => void; renewing: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const { can } = usePermissions();
  const canWrite = can('servers', 'write');
  // 10.9: one protocol switch — applied right away (PUT)
  const protocolMutation = useCertProtocolMutation();
  const sniMutation = useCertSniMutation();
  return (
    <div className="grid grid-cols-1 gap-4 bg-surface-2 px-4 pb-4 pt-2 text-sm md:grid-cols-2 md:pl-10">
      <div className="space-y-4">
        <div>
          <p className="text-xs text-fg-subtle mb-1">{t('cox_cert_all_domains')}</p>
          <div className="flex flex-wrap gap-1">
            {cert.domains.map(d => (
              <span key={d} className="px-2 py-1 bg-surface border border-line rounded text-xs font-mono break-all">{d}</span>
            ))}
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <p className="text-xs text-fg-subtle">{t('certg_type')}</p>
            <TypeBadge type={cert.type} staging={cert.acmeStaging} />
          </div>
          <div>
            <p className="text-xs text-fg-subtle">{t('cox_cert_issued')}</p>
            <p className="text-fg-muted">{cert.issuedAt ? new Date(cert.issuedAt).toLocaleDateString(locale) : '–'}</p>
          </div>
          <div>
            <p className="text-xs text-fg-subtle">{t('cert_col_expires')}</p>
            <p className="text-fg-muted">{cert.expiresAt ? new Date(cert.expiresAt).toLocaleDateString(locale) : '–'}</p>
          </div>
          <div>
            <p className="text-xs text-fg-subtle">{t('cox_cert_auto_renew')}</p>
            <p className="text-fg-muted">{cert.autoRenew ? t('cox_cert_yes') : t('cox_cert_no')}</p>
          </div>
          {cert.acmeEmail && (
            <div>
              <p className="text-xs text-fg-subtle">{t('cox_cert_acme_email')}</p>
              <p className="text-fg-muted break-all">{cert.acmeEmail}</p>
            </div>
          )}
          {cert.type === 'LETSENCRYPT' && (
            <div>
              <p className="text-xs text-fg-subtle">{t('cox_cert_le_env')}</p>
              <p className={cert.acmeStaging ? 'text-warning-fg' : 'text-fg-muted'}>
                {cert.acmeStaging ? t('cox_cert_env_staging') : t('cox_cert_env_prod')}
              </p>
            </div>
          )}
        </div>
      </div>
      {/* 10.9: the four protocol switches — applied right away */}
      <div>
        <ProtocolSwitches
          title={t('cox_cert_default_for')}
          on={protocolsOf(cert)}
          allCerts={certs}
          currentCertId={cert.id}
          showTaken={false}
          busy={!canWrite || protocolMutation.isPending}
          disabled={protocolSwitchesLocked(cert)}
          onChange={(next, changed, value) => protocolMutation.mutate({
            cert, next, changed, value, previous: value ? protocolHolder(certs, changed, cert.id) : null,
          })}
        />
        <ProtocolStateHint cert={cert} />
        {/* 10.9.9: served by name (SNI) — applied right away */}
        <div className="mt-3">
          <ProtocolSwitches
            title={t('cox_cert_sni_legend')}
            on={sniOf(cert)}
            showTaken={false}
            busy={!canWrite || sniMutation.isPending}
            onChange={(next, changed, value) => sniMutation.mutate({ cert, next, changed, value })}
          />
          <p className="mt-1 text-xs text-fg-subtle">{t('cox_cert_sni_hint_row')}</p>
        </div>
      </div>
      <div className="md:col-span-2">
        <CertServiceFacts cert={cert} allCerts={certs} />
      </div>
      {cert.lastError && (
        <div className="md:col-span-2 p-3 bg-danger-bg border border-danger-line rounded">
          <p className="text-xs font-semibold text-danger-fg mb-1 flex items-center gap-1">
            <AlertCircle size={14} /> {t('cox_cert_error_msg')}
          </p>
          {acmeErrorHint(cert.lastErrorCode) && (
            <p className="text-sm text-danger-fg mb-2">{acmeErrorHint(cert.lastErrorCode)}</p>
          )}
          <pre className="text-xs text-danger-fg whitespace-pre-wrap break-words font-mono leading-relaxed">{cert.lastError}</pre>
          {cert.type === 'LETSENCRYPT' && canStartAcme(cert) && (
            <Can area="servers" access="write">
              <button type="button" onClick={onRenew} disabled={renewing}
                className="btn-secondary mt-2 flex items-center gap-2 text-xs disabled:opacity-40">
                <RefreshCw size={14} aria-hidden="true" /> {t('cox_cert_retry')}
              </button>
            </Can>
          )}
        </div>
      )}
    </div>
  );
}

// ── Let's Encrypt Modal ───────────────────────────────────────────────────────

interface AcmeSuggestions {
  publicHostname: string | null;
  domain: string | null;
  sans: Array<{ name: string; resolvesHere: boolean; message: string }>;
  preselectServices: string[];
  /** 10.9: a proxy terminates HTTPS in front of CoreMail (HTTPS then not preselected) */
  httpsProvidedBy?: HttpsProvidedBy | null;
}

/**
 * `prefill` (10.9.2): name, domains and protocols set up front (e.g. "Zertifikat für
 * beide Namen anfordern"); the suggestions then only add the Autodiscover/Autoconfig names.
 */
function LetsEncryptModal({ onClose, allCerts, prefill = null }: {
  onClose: () => void; allCerts: Certificate[]; prefill?: AcmePrefill | null;
}) {
  const qc = useQueryClient();
  const t = useT() as Translate;
  const fid = useId();
  const lang = useLanguageStore((s) => s.lang);
  const [name, setName]         = useState(prefill?.name ?? '');
  const [domains, setDomains]   = useState(prefill?.domains.join('\n') ?? '');
  const [email, setEmail]       = useState('');
  // null = not touched yet: derived from the names below
  const [chosenProtocols, setProtocols] = useState<CertProtocol[] | null>(prefill?.protocols ?? null);
  const [autoRenew, setAutoRenew] = useState(true);
  const [staging, setStaging]   = useState(false);
  // 9.3: defaults for the public host name — protocols preselected (10.9: also HTTPS),
  // autodiscover./autoconfig. offered as additional names (on when DNS points here)
  const [extraSans, setExtraSans] = useState<Record<string, boolean>>({});
  const [prefilled, setPrefilled] = useState(false);
  const { data: suggest } = useQuery<AcmeSuggestions>({
    queryKey: ['admin-certificates-acme-suggestions'],
    queryFn: () => api.get<AcmeSuggestions>('/admin/certificates/acme-suggestions'),
    staleTime: 60_000,
  });
  useEffect(() => {
    if (prefilled || !suggest?.publicHostname) return;
    setPrefilled(true);
    setExtraSans(Object.fromEntries(suggest.sans.map(x => [x.name, x.resolvesHere])));
    if (!domains.trim()) {
      setDomains(suggest.publicHostname);
      if (!name.trim()) setName(suggest.publicHostname);
    }
  }, [suggest, prefilled, domains, name]);
  const baseDomains = parseDomainList(domains);
  const forPublicHost = !!suggest?.publicHostname && baseDomains.includes(suggest.publicHostname);
  // Only a certificate for the public host name is preselected as the default; one for another domain
  // is served by its names and must not take the default over unasked.
  // 10.9: never HTTPS while a proxy provides it (the server leaves it out as well)
  const protocols = chosenProtocols ?? (forPublicHost && suggest
    ? protocolsOf({ services: suggest.preselectServices }).filter((p) => p !== 'HTTPS' || !suggest.httpsProvidedBy) : []);
  const sanOptions = forPublicHost ? (suggest?.sans ?? []).filter(x => !baseDomains.includes(x.name)) : [];
  const allDomains = [...new Set([...baseDomains, ...sanOptions.filter(x => extraSans[x.name]).map(x => x.name)])];
  const { sni, setSni } = useSniSelection(allDomains); // incl. the extra names (autodiscover. → all four)

  const mutation = useMutation({
    mutationFn: () => api.post('/admin/certificates/letsencrypt', {
      name,
      domains: allDomains,
      email,
      // staging certificates never serve SMTP/IMAP/POP3 (refused by the server)
      ...protocolBody(staging ? protocols.filter((p) => p === 'HTTPS') : protocols),
      sniProtocols: sni,
      autoRenew,
      staging,
    }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-certificates'] });
      toast.success(t('cox_cert_le_requested'));
      onClose();
    },
    onError: (err: Error) => toast.error(err.message || t('cox_cert_request_failed')),
  });

  // 9.2.x: pre-flight — DNS, CAA, local token serving, public fetch and a real
  // validation by the Let's Encrypt staging environment (no certificate issued).
  const preflight = useMutation({
    mutationFn: () => api.post<PreflightReport>('/admin/certificates/preflight', {
      domains: allDomains,
      external: true,
    }),
    onError: (err: Error) => toast.error(err.message || t('cox_cert_check_failed')),
  });

  return (
    <Modal title={t('cox_cert_le_title')} onClose={onClose}>
      <div className="space-y-4">
        <Field label={t('cert_col_name')} id={`${fid}-name`}>
          <input id={`${fid}-name`} value={name} onChange={e => setName(e.target.value)}
            className="input" placeholder={t('cox_cert_name_ph_le')} />
        </Field>
        <Field label={t('cox_cert_domains_label')} id={`${fid}-domains`}>
          <textarea id={`${fid}-domains`} value={domains} onChange={e => setDomains(e.target.value)}
            rows={3} className="input font-mono text-sm"
            placeholder={"mail.example.com\nautodiscover.example.com"} />
          {sanOptions.length > 0 && (
            <fieldset className="mt-2 space-y-1">
              <legend className="text-xs text-fg-subtle mb-1">{t('cox_cert_extra_names')}</legend>
              {sanOptions.map(x => (
                <label key={x.name} className="flex items-start gap-2 text-sm cursor-pointer select-none">
                  <input type="checkbox" className="rounded mt-0.5" checked={!!extraSans[x.name]}
                    onChange={e => setExtraSans(prev => ({ ...prev, [x.name]: e.target.checked }))} />
                  <span>
                    <span className="font-mono">{x.name}</span>
                    <span className={`block text-xs ${x.resolvesHere ? 'text-fg-subtle' : 'text-warning-fg'}`}>{x.message}</span>
                  </span>
                </label>
              ))}
            </fieldset>
          )}
        </Field>
        <Field label={t('cox_cert_acme_email_label')} id={`${fid}-email`}>
          <input id={`${fid}-email`} type="email" value={email} onChange={e => setEmail(e.target.value)}
            className="input" placeholder="admin@example.com" />
        </Field>
        <div>
          <ProtocolSwitches on={protocols} onChange={setProtocols} allCerts={allCerts}
            disabled={staging ? MAIL_PROTOCOLS : []} httpsNote={providedByText(suggest?.httpsProvidedBy, t, lang) || undefined} />
          {staging && protocols.some((p) => p !== 'HTTPS') ? (
            <p className="mt-2 text-xs text-warning-fg">{t('cox_cert_staging_skip')}</p>
          ) : protocols.length > 0 ? (
            <p className="mt-2 text-xs text-fg-subtle">{fill(t('cox_cert_used_after'), { list: joinList(protocols, t) })}</p>
          ) : null}
        </div>
        <SniCheckboxes sni={sni} onChange={setSni} />
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <label className="flex items-center gap-2 text-sm cursor-pointer select-none">
            <input type="checkbox" checked={autoRenew} onChange={e => setAutoRenew(e.target.checked)}
              className="rounded" />
            {t('cox_cert_auto_renew_rec')}
          </label>
          <label className="flex items-center gap-2 text-sm cursor-pointer select-none text-warning-fg">
            <input type="checkbox" checked={staging} onChange={e => setStaging(e.target.checked)}
              className="rounded" />
            {t('cox_cert_staging_env')}
          </label>
        </div>
        <p className="text-xs text-fg-subtle bg-info-bg border border-info-line rounded p-2">
          <strong>{t('cox_cert_prereq_label')}</strong> {t('cox_cert_prereq_text')}
          {' '}{t('cox_cert_prereq_check_hint')}
        </p>
        {preflight.data && <PreflightResult report={preflight.data} />}
        <div className="flex flex-wrap justify-end gap-2 pt-2">
          <button onClick={onClose} className="btn-secondary">{t('action_cancel')}</button>
          <button type="button" onClick={() => preflight.mutate()} disabled={preflight.isPending || allDomains.length === 0}
            className="btn-secondary flex items-center gap-1.5">
            {preflight.isPending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <ListChecks size={14} aria-hidden="true" />}
            {t('cox_cert_check_prereq')}
          </button>
          <button onClick={() => mutation.mutate()} disabled={mutation.isPending || !name || !domains || !email}
            className="btn-primary flex items-center gap-1.5">
            {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
            {t('cox_cert_request')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── Pre-flight result ─────────────────────────────────────────────────────────

const CHECK_TONE: Record<CheckStatus, string> = {
  ok:    'text-success-fg',
  warn:  'text-warning-fg',
  error: 'text-danger-fg',
  skip:  'text-fg-subtle',
};

function CheckIcon({ status }: { status: CheckStatus }) {
  const t = useT();
  if (status === 'ok')    return <CheckCircle2 size={14} className="text-success-fg shrink-0 mt-0.5" aria-label={t('cox_cert_chk_ok')} />;
  if (status === 'warn')  return <AlertTriangle size={14} className="text-warning-fg shrink-0 mt-0.5" aria-label={t('cox_cert_chk_warn')} />;
  if (status === 'error') return <XCircle size={14} className="text-danger-fg shrink-0 mt-0.5" aria-label={t('cox_cert_st_error')} />;
  return <span className="w-3.5 shrink-0 text-center text-fg-subtle" aria-label={t('cox_cert_chk_skip')}>–</span>;
}

function PreflightResult({ report }: { report: PreflightReport }) {
  const t = useT() as Translate;
  const lang = useLanguageStore((s) => s.lang);
  // 10.9: what stands in front of CoreMail — one line per grouped hint (proxy not forwarding, port 80 unreachable)
  const hintLines = renderProxyHints(report.hints, t, lang);
  return (
    <div className="border border-line rounded-lg p-3 space-y-3 text-sm" role="status">
      <p className={`font-semibold ${report.ok ? 'text-success-fg' : 'text-danger-fg'}`}>
        {report.ok ? t('cox_cert_prereq_ok') : t('cox_cert_prereq_bad')}
      </p>
      {hintLines.length > 0 && (
        <ul className="space-y-1">
          {hintLines.map((l) => (
            <li key={l.text} className={`flex items-start gap-2 text-xs rounded px-2 py-1.5 border ${
              l.tone === 'warning' ? 'bg-warning-bg border-warning-line text-warning-fg' : 'bg-surface-2 border-line text-fg-muted'}`}>
              {l.tone === 'warning' && <AlertTriangle size={14} className="shrink-0 mt-0.5" aria-hidden="true" />}
              <span className="break-words">{l.text}</span>
            </li>
          ))}
        </ul>
      )}
      {report.domains.map(d => (
        <div key={d.domain}>
          <p className="font-mono text-xs text-fg mb-1">{d.domain}</p>
          <ul className="space-y-1">
            {d.checks.map(c => (
              <li key={c.id} className="flex items-start gap-2 text-xs">
                <CheckIcon status={c.status} />
                <PreflightCheckText check={c} t={t} lang={lang} />
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div className="flex items-start gap-2 text-xs border-t border-line pt-2">
        <CheckIcon status={report.external.status} />
        <span className={CHECK_TONE[report.external.status]}>
          <span className="font-medium">{t('cox_cert_external_check')}</span> {report.external.message}
          {acmeErrorHint(report.external.code) && <span className="block mt-1">{acmeErrorHint(report.external.code)}</span>}
        </span>
      </div>
    </div>
  );
}

/**
 * 10.9: one check line. A 'public' check with a proxy hint shows the rendered hint
 * (the server's English message stays as the tooltip and as the fallback) and the
 * evidence compactly (status code, Server header, certificate CN).
 */
function PreflightCheckText({ check: c, t, lang }: { check: PreflightCheck; t: Translate; lang: string }) {
  const hinted = c.hint ? renderProxyHint(c.hint, t, lang) : null;
  const evidence = c.id === 'public' ? evidenceText([c.evidence, c.evidence443, hintEvidence(c.hint)], t) : '';
  return (
    <span className={CHECK_TONE[c.status]} title={hinted ? c.message : undefined}>
      <span className="font-medium">{CHECK_LABELS[c.id] ?? c.id}:</span> {hinted ?? c.message}
      {evidence && <span className="block text-xs text-fg-subtle font-mono break-words">{evidence}</span>}
    </span>
  );
}

// ── Upload Modal ──────────────────────────────────────────────────────────────

function UploadModal({ onClose, allCerts }: { onClose: () => void; allCerts: Certificate[] }) {
  const qc = useQueryClient();
  const t = useT();
  const fid = useId();
  const [name, setName]         = useState('');
  const [domains, setDomains]   = useState('');
  const [protocols, setProtocols] = useState<CertProtocol[]>([]);
  const [certPem, setCertPem]   = useState('');
  const [keyPem, setKeyPem]     = useState('');
  const [chainPem, setChainPem] = useState('');
  const { sni, setSni } = useSniSelection(parseDomainList(domains));

  const mutation = useMutation({
    mutationFn: () => api.post('/admin/certificates/upload', {
      name,
      domains: domains.split('\n').map(d => d.trim()).filter(Boolean),
      ...protocolBody(protocols),
      sniProtocols: sni,
      certPem,
      keyPem,
      ...(chainPem.trim() ? { chainPem } : {}),
    }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-certificates'] });
      toast.success(t('cox_cert_uploaded'));
      onClose();
    },
    onError: (err: Error) => toast.error(err.message || t('cox_cert_upload_failed')),
  });

  return (
    <Modal title={t('cox_cert_upload_title')} onClose={onClose}>
      <div className="space-y-4">
        <Field label={t('cert_col_name')} id={`${fid}-name`}>
          <input id={`${fid}-name`} value={name} onChange={e => setName(e.target.value)}
            className="input" placeholder={t('cox_cert_name_ph_upload')} />
        </Field>
        <Field label={t('cox_cert_domains_label')} id={`${fid}-domains`}>
          <textarea id={`${fid}-domains`} value={domains} onChange={e => setDomains(e.target.value)}
            rows={2} className="input font-mono text-sm" placeholder="mail.example.com" />
        </Field>
        <ProtocolSwitches on={protocols} onChange={setProtocols} allCerts={allCerts} />
        <SniCheckboxes sni={sni} onChange={setSni} />
        <Field label={t('cox_cert_pem')} id={`${fid}-cert`}>
          <textarea id={`${fid}-cert`} value={certPem} onChange={e => setCertPem(e.target.value)}
            rows={5} className="input font-mono text-xs"
            placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"} />
        </Field>
        <Field label={t('cox_cert_key_pem')} id={`${fid}-key`}>
          <textarea id={`${fid}-key`} value={keyPem} onChange={e => setKeyPem(e.target.value)}
            rows={5} className="input font-mono text-xs"
            placeholder={"-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"} />
        </Field>
        <Field label={t('cox_cert_chain_pem')} id={`${fid}-chain`}>
          <textarea id={`${fid}-chain`} value={chainPem} onChange={e => setChainPem(e.target.value)}
            rows={3} className="input font-mono text-xs"
            placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"} />
        </Field>
        <div className="flex justify-end gap-2 pt-2">
          <button onClick={onClose} className="btn-secondary">{t('action_cancel')}</button>
          <button onClick={() => mutation.mutate()} disabled={mutation.isPending || !name || !certPem || !keyPem}
            className="btn-primary flex items-center gap-1.5">
            {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
            {t('cox_cert_upload')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── Self-Signed Modal ─────────────────────────────────────────────────────────

function SelfSignedModal({ onClose, allCerts }: { onClose: () => void; allCerts: Certificate[] }) {
  const qc = useQueryClient();
  const t = useT();
  const fid = useId();
  const [name, setName]         = useState('');
  const [domains, setDomains]   = useState('');
  const [protocols, setProtocols] = useState<CertProtocol[]>([]);
  const [days, setDays]         = useState(365);
  const { sni, setSni } = useSniSelection(parseDomainList(domains));

  const mutation = useMutation({
    mutationFn: () => api.post('/admin/certificates/self-signed', {
      name,
      domains: domains.split('\n').map(d => d.trim()).filter(Boolean),
      ...protocolBody(protocols),
      sniProtocols: sni,
      days,
    }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-certificates'] });
      toast.success(t('cox_cert_self_created'));
      onClose();
    },
    onError: (err: Error) => toast.error(err.message || t('cox_cert_self_failed')),
  });

  return (
    <Modal title={t('cox_cert_self_title')} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-xs text-warning-fg bg-warning-bg border border-warning-line rounded p-2">
          {t('cox_cert_self_warning')}
        </p>
        <Field label={t('cert_col_name')} id={`${fid}-name`}>
          <input id={`${fid}-name`} value={name} onChange={e => setName(e.target.value)}
            className="input" placeholder={t('cox_cert_name_ph_self')} />
        </Field>
        <Field label={t('cox_cert_domains_label')} id={`${fid}-domains`}>
          <textarea id={`${fid}-domains`} value={domains} onChange={e => setDomains(e.target.value)}
            rows={2} className="input font-mono text-sm" placeholder="localhost" />
        </Field>
        <ProtocolSwitches on={protocols} onChange={setProtocols} allCerts={allCerts} />
        <SniCheckboxes sni={sni} onChange={setSni} />
        <Field label={t('cox_cert_validity')} id={`${fid}-days`}>
          <NumberInput id={`${fid}-days`} value={days} onValueChange={setDays}
            min={1} max={3650} className="input w-32" aria-describedby={`${fid}-days-hint`} />
          <p id={`${fid}-days-hint`} className="mt-1 text-xs text-fg-subtle">{t('cox_cert_validity_hint')}</p>
        </Field>
        <div className="flex justify-end gap-2 pt-2">
          <button onClick={onClose} className="btn-secondary">{t('action_cancel')}</button>
          <button onClick={() => mutation.mutate()} disabled={mutation.isPending || !name || !domains}
            className="btn-primary flex items-center gap-1.5">
            {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
            {t('cox_cert_generate')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── Edit Cert Modal ───────────────────────────────────────────────────────────

function EditCertModal({ cert, allCerts, onClose }: {
  cert:      Certificate;
  allCerts:  Certificate[];
  onClose:   () => void;
}) {
  const qc = useQueryClient();
  const t = useT() as Translate;
  const fid = useId();
  const recheckServed = useRecheckServedSoon();
  const [name, setName]         = useState(cert.name);
  const [protocols, setProtocols] = useState<CertProtocol[]>(protocolsOf(cert));
  const [autoRenew, setAutoRenew] = useState(cert.autoRenew);
  const [staging, setStaging] = useState(!!cert.acmeStaging);

  const mutation = useMutation({
    mutationFn: () => api.put<{ protocolApplied?: boolean; protocolPending?: string }>(`/admin/certificates/${cert.id}`, {
      name,
      ...protocolBody(protocols),
      ...(cert.type === 'LETSENCRYPT' ? { autoRenew, acmeStaging: staging } : {}),
    }),
    onSuccess: (res) => {
      void qc.invalidateQueries({ queryKey: ['admin-certificates'] });
      // 9.3: the assignment is applied right away — re-check what the ports serve
      recheckServed();
      toast.success(res?.protocolApplied && protocols.length > 0
        ? listText(t, 'cox_cert_saved', protocols)
        : t('cox_cert_updated'));
      onClose();
    },
    onError: (err: unknown) => {
      const msg = (err as { message?: string })?.message ?? t('cox_cert_update_failed');
      toast.error(msg);
    },
  });

  return (
    <Modal title={t('cox_cert_edit_dialog')} onClose={onClose}>
      <div className="space-y-4">
        {/* Read-only info: type, status, domains */}
        <div className="flex items-center gap-2 flex-wrap">
          <TypeBadge type={cert.type} staging={cert.acmeStaging} />
          <StatusBadge status={cert.status} expiresAt={cert.expiresAt} />
        </div>
        <div>
          <p className="text-xs text-fg-subtle mb-1">{t('cox_cert_domains_ro')}</p>
          <div className="flex flex-wrap gap-1">
            {cert.domains.map(d => (
              <span key={d} className="px-2 py-0.5 bg-surface-2 border border-line rounded text-xs font-mono">{d}</span>
            ))}
          </div>
        </div>
        {/* Editable fields */}
        <Field label={t('cert_col_name')} id={`${fid}-name`}>
          <input
            id={`${fid}-name`}
            value={name}
            onChange={e => setName(e.target.value)}
            className="input"
            placeholder={t('cox_cert_name_ph_edit')}
          />
        </Field>
        <div>
          {/* 10.9: SMTP, IMAP, POP3 and HTTPS — each on its own */}
          <ProtocolSwitches on={protocols} onChange={setProtocols} allCerts={allCerts} currentCertId={cert.id}
            disabled={protocolSwitchesLocked(cert, staging)} />
          <EditServicesHint cert={cert} wanted={protocols} staging={staging} />
        </div>
        {cert.type === 'LETSENCRYPT' && (
          <label className="flex items-center gap-2 text-sm cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoRenew}
              onChange={e => setAutoRenew(e.target.checked)}
              className="rounded"
            />
            {t('cox_cert_auto_renew_30')}
          </label>
        )}
        {cert.type === 'LETSENCRYPT' && (
          <div>
            <label className="flex items-center gap-2 text-sm cursor-pointer select-none text-warning-fg">
              <input
                type="checkbox"
                checked={staging}
                onChange={e => setStaging(e.target.checked)}
                className="rounded"
              />
              {t('cox_cert_staging_env')}
            </label>
            {staging !== !!cert.acmeStaging && (
              <p className="mt-1 text-xs text-fg-subtle">{t('cox_cert_staging_next')}</p>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <button onClick={onClose} className="btn-secondary">{t('action_cancel')}</button>
          <button
            onClick={() => mutation.mutate()}
            disabled={mutation.isPending || !name.trim()}
            className="btn-primary flex items-center gap-1.5">
            {mutation.isPending && <Loader2 size={14} className="animate-spin" />}
            {t('action_save')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * 9.3 / 10.9: honest wording — the switches ARE the assignment (PUT applies
 * each protocol immediately; module level, not inline).
 */
function EditServicesHint({ cert, wanted, staging }: { cert: Certificate; wanted: readonly CertProtocol[]; staging: boolean }) {
  const t = useT() as Translate;
  const current = protocolsOf(cert);
  const add = wanted.filter((p) => !current.includes(p));
  const remove = current.filter((p) => !wanted.includes(p));
  const lines: Array<{ text: string; tone: string }> = [];
  if (isStagingCert(cert, staging) && wanted.some((p) => p !== 'HTTPS')) {
    lines.push({ text: t('cox_cert_staging_refused'), tone: 'text-danger-fg bg-danger-bg border-danger-line' });
  } else if (add.length > 0) {
    lines.push({
      text: listText(t, isCertUsable(cert.status, cert.expiresAt) ? 'cox_cert_add_now' : 'cox_cert_add_later', add),
      tone: 'text-info-fg bg-info-bg border-info-line',
    });
  }
  if (remove.length > 0) {
    lines.push({
      text: listText(t, cert.type === 'SELF_SIGNED' ? 'cox_cert_needs_other' : 'cox_cert_remove', remove),
      tone: 'text-warning-fg bg-warning-bg border-warning-line',
    });
  }
  if (lines.length === 0) return <ProtocolStateHint cert={cert} staging={staging} />;
  return (
    <>
      {lines.map((l) => <p key={l.text} className={`mt-2 text-xs border rounded px-2 py-1 ${l.tone}`} role="status">{l.text}</p>)}
    </>
  );
}

// ── UI-Helpers ────────────────────────────────────────────────────────────────

function Modal({ title, children, onClose }: { title: string; children: React.ReactNode; onClose: () => void }) {
  const t = useT();
  const titleId = useId();
  return (
    <AccessibleModal
      onClose={onClose}
      labelledBy={titleId}
      overlayClassName="fixed inset-0 z-50 flex items-center justify-center bg-scrim/40 p-4"
      className="bg-surface rounded-xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto"
    >
        <div className="flex items-center justify-between px-5 py-4 border-b border-line">
          <h2 id={titleId} className="font-semibold text-fg">{title}</h2>
          <button type="button" onClick={onClose} aria-label={t('action_close')} className="text-fg-subtle hover:text-fg-muted transition-colors">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="p-5">{children}</div>
    </AccessibleModal>
  );
}

function Field({ label, id, children }: { label: string; id: string; children: React.ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-fg-muted mb-1">{label}</label>
      {children}
    </div>
  );
}
