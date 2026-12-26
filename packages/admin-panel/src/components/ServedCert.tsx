/**
 * 9.3: what the mail ports (and, since w2b, the integrated HTTPS server) really serve.
 *
 * ServedCertWarning — banner (SSL/TLS page + dashboard) when a mail port serves
 *   a self-signed, name-mismatched or expired certificate, with "„X“ für IMAP
 *   verwenden" (10.9.2: moves only the warning mail protocols); also when
 *   the private key of a certificate in use cannot be read (w1), and when the
 *   integrated HTTPS server serves a wrong certificate (w2b).
 * CertServiceChips  — w2b: per service a certificate holds (SMTP, IMAP, POP3,
 *   HTTPS) a status chip in the certificate overview; the tooltip lists the ports.
 * PublicHttpsStatus — 10.8.2: status line of the public HTTPS check + "Jetzt prüfen".
 * PartialCoverageInfo — 10.9.2: info line when a protocol certificate covers only
 *   imap.<domain> / smtp.<domain>, not the public host name.
 * 10.8.2: the HTTPS warning and the HTTPS chip follow the public HTTPS check
 *   (lib/publicHttps.ts) when the server provides it.
 */
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { AlertTriangle, Check, CheckCircle2, HelpCircle, Info, Loader2, RefreshCw, type LucideIcon } from 'lucide-react';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { useLanguageStore } from '../store/language.js';
import {
  frontStatus, httpsProblemView, publicHttpsChip, publicHttpsLine, reportFront, type HttpsProblemView, type PublicHttpsFields,
  type PublicHttpsResult, type Translate,
} from '../lib/publicHttps.js';
import { httpsByProxyText, renderProxyHint, type FrontInfo } from '../lib/proxyHints.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { Can } from './Can.js';
import {
  bothNamesPrefill, certServiceChips, fixActionText, fixBody, fixButtonText, fixToast, httpsServedProblem, httpsSwitchName, httpsWarningText,
  httpsNameRow, mailBannerFix, partialCoverageNotes, protocolBadges, protocolFixes, rowFix, unreadableKeyText, warningSummary, type AcmePrefill,
  type BadgeLook, type ProtocolBadge, type ProtocolFix, type ServedPort, type ServedReport, type UnreadableKeyCert,
} from '../lib/servedCert.js';
import {
  isCertUsable, isStagingCert, protocolBody, protocolHolder, protocolMoveToast, protocolsOf, sniOf, toggleProtocol, type CertProtocol,
  type LockableCert, type ProtocolCert,
} from '../lib/mailProtocols.js';

export const SERVED_CERT_QUERY_KEY = ['admin-certificates-served'] as const;

type ServedWithPublic = ServedReport & PublicHttpsFields;

export function useServedCert(enabled = true) {
  return useQuery<ServedWithPublic>({
    queryKey: SERVED_CERT_QUERY_KEY,
    queryFn: () => api.get<ServedWithPublic>('/admin/certificates/served'),
    refetchInterval: 60_000,
    enabled,
  });
}

/** Re-probes the ports shortly after a certificate change (the servers reload within a second). */
export function useRecheckServedSoon(): () => void {
  const qc = useQueryClient();
  return () => { setTimeout(() => void qc.invalidateQueries({ queryKey: SERVED_CERT_QUERY_KEY }), 2_000); };
}

/** 10.12: `bare` renders a message as one item of the SSL/TLS page's combined status banner (no own box, no own role). */
function Box({ bare, box, role, bareClass = '', children }: {
  bare: boolean; box: string; role?: 'alert' | 'status'; bareClass?: string; children: ReactNode;
}) {
  return bare
    ? <li className={`flex items-start gap-3 ${bareClass}`}>{children}</li>
    : <div role={role} className={box}>{children}</div>;
}

/** 10.12: true while ServedCertWarning warns or a HTTPS name is invalid — the SSL/TLS page colours its status banner by it. */
export function useServedCertWarns(): boolean {
  const { can } = usePermissions();
  const { data } = useServedCert(can('servers', 'read'));
  const t = useT() as Translate;
  const lang = useLanguageStore((s) => s.lang);
  if (!data) return false;
  if ((data.unreadableKeys ?? []).length > 0 || data.problem) return true;
  if (data.httpsTrust !== undefined ? httpsProblemView(data, t, lang) : httpsServedProblem(data)) return true;
  return (data.httpsNames ?? []).map(httpsNameRow).some((r) => r.invalid);
}

export interface ProtocolChange {
  cert:      { id: string; name: string };
  /** All protocols of the certificate after the change. */
  next:      CertProtocol[];
  changed:   CertProtocol;
  value:     boolean;
  /** The certificate that held `changed` before (protocolHolder), for the toast. */
  previous?: string | null;
}

/**
 * 10.9: one protocol switch of a certificate, applied right away (PUT
 * { services, https }) — shared by the badges in the certificate list and the
 * switches in the expanded row of the SSL/TLS page.
 */
export function useCertProtocolMutation() {
  const qc = useQueryClient();
  const recheck = useRecheckServedSoon();
  return useMutation({
    mutationFn: ({ cert, next }: ProtocolChange) =>
      api.put<{ protocolApplied?: boolean; protocolPending?: string }>(`/admin/certificates/${cert.id}`, protocolBody(next)),
    onSuccess: (res, { cert, changed, value, previous }) => {
      void qc.invalidateQueries({ queryKey: ['admin-certificates'] });
      recheck();
      toast.success(protocolMoveToast(changed, value, cert.name, previous ?? null, res?.protocolPending === 'no-pem'));
    },
    onError: (err: unknown) => toast.error((err as { message?: string })?.message ?? 'Umschalten fehlgeschlagen'),
  });
}

/**
 * 10.9.9: one "served by name (SNI)" switch of a certificate, applied right away
 * (PUT { sniProtocols }) — shared by the list badges and the expanded row.
 */
export function useCertSniMutation() {
  const qc = useQueryClient();
  const recheck = useRecheckServedSoon();
  return useMutation({
    mutationFn: ({ cert, next }: { cert: { id: string; name: string }; next: CertProtocol[]; changed: CertProtocol; value: boolean }) =>
      api.put(`/admin/certificates/${cert.id}`, { sniProtocols: next }),
    onSuccess: (_res, { cert, changed, value }) => {
      void qc.invalidateQueries({ queryKey: ['admin-certificates'] });
      recheck();
      toast.success(`${changed}: ${value ? 'wird' : 'wird nicht mehr'} für die Namen von „${cert.name}“ ausgeliefert`);
    },
    onError: (err: unknown) => toast.error((err as { message?: string })?.message ?? 'Umschalten fehlgeschlagen'),
  });
}

/**
 * 10.9.2: applies a fix — switches exactly its protocols on for its certificate;
 * the other protocols stay where they are. The body (fixBody) is built from a
 * fresh certificate list fetched right before the PUT (the cached one may be
 * stale after another switch) and carries `https` only when HTTPS moves.
 */
function useApplyFix() {
  const qc = useQueryClient();
  const recheck = useRecheckServedSoon();
  return useMutation({
    mutationFn: async ({ fix }: { fix: ProtocolFix }) => {
      const certs = await qc.fetchQuery({
        queryKey: ['admin-certificates'],
        queryFn: () => api.get<ProtocolCert[]>('/admin/certificates'),
        staleTime: 0,
      });
      return api.put<{ protocolApplied?: boolean; protocolPending?: string }>(`/admin/certificates/${fix.id}`,
        fixBody(fix, certs.find((c) => c.id === fix.id)));
    },
    onSuccess: (res, { fix }) => {
      toast.success(fixToast(fix, res?.protocolPending === 'no-pem'));
      void qc.invalidateQueries({ queryKey: ['admin-certificates'] });
      recheck();
    },
    onError: (err: unknown) => toast.error((err as { message?: string })?.message ?? 'Zuweisung fehlgeschlagen'),
  });
}

/** Certificates in use whose private key cannot be read (mail ports serve the self-signed replacement). */
function UnreadableKeyWarning({ certs, linkToCertificates, bare }: { certs: UnreadableKeyCert[]; linkToCertificates: boolean; bare: boolean }) {
  return (
    <Box bare={bare} role="alert" box="mb-4 px-4 py-3 bg-warning-bg border border-warning-line rounded-xl flex items-start gap-3 text-sm text-warning-fg">
      <AlertTriangle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
      <ul className="flex-1 space-y-1">
        {certs.map((c) => <li key={c.id}><strong>{unreadableKeyText(c)}</strong></li>)}
      </ul>
      {linkToCertificates && (
        <Link to="/certificates" className="btn-secondary text-xs text-center shrink-0">SSL/TLS öffnen</Link>
      )}
    </Box>
  );
}

/** Warning banners; render nothing while every mail port serves a matching, trusted name and every key is readable. */
export function ServedCertWarning({ linkToCertificates = false, bare = false }: { linkToCertificates?: boolean; bare?: boolean }) {
  const { can } = usePermissions();
  const { data } = useServedCert(can('servers', 'read'));
  const t = useT() as Translate;
  const lang = useLanguageStore((s) => s.lang);
  const unreadable = data?.unreadableKeys ?? [];
  // 10.8.2: servers with the public HTTPS check decide by it; older servers by the integrated server's probe
  const publicView = data?.httpsTrust !== undefined ? httpsProblemView(data, t, lang) : null;
  const https = data?.httpsTrust === undefined ? httpsServedProblem(data) : null;
  return (
    <>
      {unreadable.length > 0 && <UnreadableKeyWarning certs={unreadable} linkToCertificates={linkToCertificates} bare={bare} />}
      {data?.problem && <ServedPortsWarning data={data} linkToCertificates={linkToCertificates} bare={bare} />}
      {data && https && <HttpsServedWarning data={data} https={https} linkToCertificates={linkToCertificates} bare={bare} />}
      {publicView && <PublicHttpsWarning view={publicView} linkToCertificates={linkToCertificates} bare={bare} />}
    </>
  );
}

/** 10.8.2: the public HTTPS endpoint presents an invalid certificate (reason, presented certificate, what to do). */
function PublicHttpsWarning({ view, linkToCertificates, bare }: { view: HttpsProblemView; linkToCertificates: boolean; bare: boolean }) {
  return (
    <Box bare={bare} role="alert" box="mb-4 px-4 py-3 bg-warning-bg border border-warning-line rounded-xl flex items-start gap-3 text-sm text-warning-fg">
      <AlertTriangle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
      <div className="flex-1 space-y-1">
        <p><strong>{view.reason}</strong></p>
        {view.presented && <p className="text-xs">{view.presented}</p>}
        <p className="text-xs">{view.hint}</p>
      </div>
      {linkToCertificates && (
        <Link to="/certificates" className="btn-secondary text-xs text-center shrink-0">SSL/TLS öffnen</Link>
      )}
    </Box>
  );
}

/**
 * 10.8.2: status line of the public HTTPS check on the SSL/TLS page (valid, valid via
 * a proxy / ingress in front, not verifiable, checking) with "Jetzt prüfen". An invalid
 * result is the warning banner above. Nothing on servers before 10.8.2.
 */
export function PublicHttpsStatus({ bare = false }: { bare?: boolean }) {
  const { can } = usePermissions();
  const { data } = useServedCert(can('servers', 'read'));
  const t = useT() as Translate;
  const lang = useLanguageStore((s) => s.lang);
  const qc = useQueryClient();
  const check = useMutation({
    mutationFn: () => api.post<PublicHttpsResult>('/admin/certificates/https-check'),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: SERVED_CERT_QUERY_KEY }); },
    onError: (err: unknown) => toast.error((err as { message?: string })?.message ?? t('https_check_failed')),
  });
  const line = publicHttpsLine(data, t, lang);
  // 10.9: what stands in front of CoreMail (standalone / passthrough: a neutral line; terminated: an info box
  // that replaces the "valid" line — the proxy's certificate is what clients see)
  const front = frontStatus(data, t, lang);
  if (!line && !front) return null;
  const showLine = line && !(front?.kind === 'terminated' && line.kind === 'valid');
  const Icon = line?.kind === 'valid' ? CheckCircle2 : HelpCircle;
  return (
    <Box bare={bare} bareClass="text-xs" box="mb-4 flex items-start gap-2 text-xs">
      <div className="flex-1 space-y-1">
        {front?.kind === 'terminated' && (
          <div role="status" className="px-3 py-2 bg-info-bg border border-info-line rounded-lg flex items-start gap-2 text-info-fg">
            <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="font-medium">{front.text}</p>
              <p>{front.mail}</p>
            </div>
          </div>
        )}
        {showLine && (
          <p role="status" className={`flex items-start gap-1.5 ${line.kind === 'valid' ? 'text-success-fg' : 'text-fg-muted'}`}>
            <Icon size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>{line.text}</span>
          </p>
        )}
        {front && front.kind !== 'terminated' && <p className="text-fg-muted">{front.text}</p>}
      </div>
      <Can area="servers" access="write">
        <button type="button" className="btn-secondary text-xs flex items-center gap-1 shrink-0 disabled:opacity-40"
          disabled={check.isPending} onClick={() => check.mutate()}>
          {check.isPending
            ? <Loader2 size={12} className="animate-spin" aria-hidden="true" />
            : <RefreshCw size={12} aria-hidden="true" />}
          {t('https_check_now')}
        </button>
      </Can>
    </Box>
  );
}

/**
 * 10.9.9: the public HTTPS check per host name of the mail domains — warning style when
 * one is invalid, collapsed (details/summary) when all are valid. Nothing while empty.
 * 10.25.0: with an invalid name only the invalid ones are listed; the summary gives the count.
 */
export function HttpsNamesList({ bare = false }: { bare?: boolean }) {
  const { can } = usePermissions();
  const { data } = useServedCert(can('servers', 'read'));
  const rows = (data?.httpsNames ?? []).map(httpsNameRow);
  if (rows.length === 0) return null;
  const invalid = rows.filter((r) => r.invalid);
  const bad = invalid.length > 0;
  const list = (
    <details open={bad} className={bare ? 'text-xs' : `mb-4 text-xs rounded-lg border px-3 py-2 ${bad ? 'bg-warning-bg border-warning-line text-warning-fg' : 'border-line text-fg-muted'}`}>
      <summary className="cursor-pointer font-medium">
        {bad ? `HTTPS-Namen: ${invalid.length} von ${rows.length} ohne gültiges Zertifikat (die übrigen sind gültig)` : `HTTPS-Namen (${rows.length}) – alle gültig`}
        {(data?.httpsNamesTotal ?? 0) > rows.length ? ` · ${rows.length} von ${data?.httpsNamesTotal} geprüft (weitere folgen bei den nächsten Prüfungen)` : ''}
      </summary>
      <ul className="mt-1 space-y-0.5">
        {(bad ? invalid : rows).map((r) => (
          <li key={r.hostname} className="flex flex-wrap gap-x-2">
            <span className="font-mono">{r.hostname}</span>
            <span><span aria-hidden="true">{r.mark} </span>{r.text}</span>
            <span>· {r.certName}</span>
          </li>
        ))}
      </ul>
    </details>
  );
  return bare ? <li>{list}</li> : list;
}

/**
 * 10.9.2: a mail protocol serves a trusted certificate for its protocol host name
 * (imap.<domain>) but not for the public host name — a muted info line (no warning,
 * no "Jetzt zuweisen") with "Zertifikat für beide Namen anfordern", which opens the
 * Let's Encrypt dialog prefilled (bothNamesPrefill). Nothing without such a port.
 */
export function PartialCoverageInfo({ allCerts, onRequestBoth, bare = false }: {
  bare?: boolean;
  allCerts?: readonly LockableCert[];
  onRequestBoth: (prefill: AcmePrefill) => void;
}) {
  const { can } = usePermissions();
  const { data } = useServedCert(can('servers', 'read'));
  const notes = partialCoverageNotes(data);
  const prefill = bothNamesPrefill(data, allCerts);
  if (notes.length === 0 || !prefill) return null;
  return (
    <Box bare={bare} bareClass="text-xs" box="mb-4 flex items-start gap-2 text-xs">
      <p role="status" className="flex-1 flex items-start gap-1.5 text-fg-muted">
        <Info size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
        <span>{notes.map((n) => n.text).join(' ')}</span>
      </p>
      <Can area="servers" access="write">
        <button type="button" className="btn-secondary text-xs shrink-0" onClick={() => onRequestBoth(prefill)}>
          Zertifikat für beide Namen anfordern
        </button>
      </Can>
    </Box>
  );
}

/** w2b: the integrated HTTPS server serves a self-signed / name-mismatched / expired certificate. */
function HttpsServedWarning({ data, https, linkToCertificates, bare }: { data: ServedReport; https: ServedPort; linkToCertificates: boolean; bare: boolean }) {
  return (
    <Box bare={bare} role="alert" box="mb-4 px-4 py-3 bg-warning-bg border border-warning-line rounded-xl flex items-start gap-3 text-sm text-warning-fg">
      <AlertTriangle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
      <div className="flex-1 space-y-1">
        <p>
          <strong>{httpsSwitchName(https.port)} liefert kein passendes Zertifikat für {data.hostname}.</strong>{' '}
          Browser, Desktop-Mailprogramme und Mobilgeräte warnen oder verbinden sich nicht (Webmail, ActiveSync, Autodiscover, MAPI).
        </p>
        <p className="text-xs">{httpsWarningText(data, https)}</p>
        {data.suggestedCert
          ? <p className="text-xs">Passendes Zertifikat vorhanden: <span className="font-mono">{data.suggestedCert.name}</span> — mit dem Schloss-Schalter in seiner Zeile für HTTPS einschalten.</p>
          : <p className="text-xs">Kein vertrauenswürdiges Zertifikat für {data.hostname} vorhanden — bitte ein Let's Encrypt-Zertifikat anfordern.</p>}
      </div>
      {linkToCertificates && (
        <Link to="/certificates" className="btn-secondary text-xs text-center shrink-0">SSL/TLS öffnen</Link>
      )}
    </Box>
  );
}

/**
 * A mail port serves a self-signed / name-mismatched / expired certificate. 10.9.2: the
 * button names its target and moves only the warning mail protocols ("„X“ für IMAP verwenden").
 */
function ServedPortsWarning({ data, linkToCertificates, bare }: { data: ServedReport; linkToCertificates: boolean; bare: boolean }) {
  const assign = useApplyFix();
  const { can } = usePermissions();
  // the target's current protocols (the PUT sets all of them) — the SSL/TLS page's query, shared cache
  const { data: certs } = useQuery<ProtocolCert[]>({
    queryKey: ['admin-certificates'],
    queryFn: () => api.get<ProtocolCert[]>('/admin/certificates'),
    enabled: !!data.suggestedCert && can('servers', 'write'),
  });
  const fix = certs ? mailBannerFix(data, certs) : null;
  const target = fix ? certs?.find((c) => c.id === fix.id) : undefined;
  return (
    <Box bare={bare} role="alert" box="mb-4 px-4 py-3 bg-warning-bg border border-warning-line rounded-xl flex items-start gap-3 text-sm text-warning-fg">
      <AlertTriangle size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
      <div className="flex-1 space-y-1">
        <p>
          <strong>Mail-Ports liefern kein passendes Zertifikat für {data.hostname}.</strong>{' '}
          Mail-Programme (Desktop, iPhone) melden „Zertifikat unbekannt“ und verbinden sich nicht.
        </p>
        <p className="text-xs">{warningSummary(data)}</p>
        {data.suggestedCert
          ? <p className="text-xs">Passendes Zertifikat vorhanden: <span className="font-mono">{data.suggestedCert.name}</span></p>
          : <p className="text-xs">Kein vertrauenswürdiges Zertifikat für {data.hostname} vorhanden — bitte ein Let's Encrypt-Zertifikat anfordern.</p>}
      </div>
      <div className="flex flex-col gap-1.5 shrink-0">
        {fix && target && (
          <Can area="servers" access="write">
            <button type="button" className="btn-primary text-xs flex items-center gap-1.5 disabled:opacity-40"
              disabled={assign.isPending} onClick={() => assign.mutate({ fix })}>
              {assign.isPending && <Loader2 size={13} className="animate-spin" aria-hidden="true" />}
              {fixActionText(fix)}
            </button>
          </Can>
        )}
        {linkToCertificates && (
          <Link to="/certificates" className="btn-secondary text-xs text-center">SSL/TLS öffnen</Link>
        )}
      </div>
    </Box>
  );
}

const BADGE_LOOK: Record<BadgeLook, { Icon: LucideIcon | null; className: string }> = {
  ok:      { Icon: CheckCircle2,  className: 'bg-success-bg text-success-fg border-success-line' },
  warning: { Icon: AlertTriangle, className: 'bg-warning-bg text-warning-fg border-warning-line' },
  off:     { Icon: null,          className: 'bg-surface-2 text-fg-muted border-line' },
  pending: { Icon: null,          className: 'bg-surface-2 text-fg-muted border-line border-dashed' },
  // 10.9.9: served by name only — outline, not filled, with a check (not by colour alone)
  sni:     { Icon: Check,         className: 'bg-transparent text-success-fg border-success-line' },
};

/**
 * 10.9: one protocol badge of a certificate row (icon + name, state not by
 * colour alone). For admins with servers write access it is the switch itself
 * (aria-pressed = assigned; aria-disabled with the reason in the tooltip where
 * the dialog switch is locked), for read-only admins a plain badge. The tooltip
 * opens on hover and keyboard focus, stays open while hovered, closes with
 * Escape; it is positioned fixed so the scrolling table does not clip it.
 */
function ProtocolBadgeChip({ badge, interactive, busy, onToggle, onMakeDefault }: {
  badge:         ProtocolBadge;
  interactive:   boolean;
  busy:          boolean;
  /** Switches "served by name" on / off (not for the default badge). */
  onToggle:      () => void;
  /** Served-by-name badge: "Als Standard setzen". */
  onMakeDefault: () => void;
}) {
  const tipId = useId();
  const wrapRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<CSSProperties | null>(null);
  const open = () => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom, left: r.left });
  };
  const close = () => setPos(null);

  useEffect(() => {
    if (!pos) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPos(null); };
    const onScroll = () => setPos(null);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [pos]);

  const { Icon, className } = BADGE_LOOK[badge.look];
  const isDefault = badge.state === 'default';
  const locked = badge.lockReason !== null || isDefault;
  const base = `inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-xs font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg ${className}`;
  const label = <>
    {Icon && <Icon size={12} aria-hidden="true" />}{badge.protocol}{isDefault && ' · Standard'}
    {badge.nameHint && <Info size={11} aria-hidden="true" />}
  </>;
  const lines = interactive && !locked ? [...badge.lines, `Klicken: ${badge.actionLabel}`] : badge.lines;
  // blur only closes the tooltip when the focus leaves the whole chip (the tooltip holds a button)
  const blur = (e: React.FocusEvent) => { if (!wrapRef.current?.contains(e.relatedTarget as Node | null)) close(); };
  return (
    <span ref={wrapRef} className="inline-flex" onMouseEnter={open} onMouseLeave={close}>
      {interactive ? (
        <button type="button" aria-pressed={isDefault || badge.state === 'sni'} aria-label={badge.actionLabel} aria-describedby={tipId}
          aria-disabled={locked || busy || undefined} onFocus={open} onBlur={blur}
          onClick={() => { if (!locked && !busy) onToggle(); }}
          className={`${base} ${locked || busy ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
          {label}
        </button>
      ) : (
        <span tabIndex={0} aria-describedby={tipId} onFocus={open} onBlur={blur} className={base}>
          {label}
        </span>
      )}
      {/* pt-1: the gap below the badge belongs to the tooltip, so it stays open while the pointer moves onto it */}
      <div id={tipId} role="tooltip" hidden={!pos} style={pos ?? undefined} className="fixed z-50 pt-1">
        <div className="max-w-sm px-3 py-2 bg-surface border border-line rounded-lg shadow-lg text-xs text-fg text-left">
          <p className="font-semibold mb-1">{lines[0]}</p>
          <ul className="space-y-0.5">
            {lines.slice(1).map((d) => <li key={d}>{d}</li>)}
          </ul>
          {interactive && badge.state === 'sni' && (
            <button type="button" className="btn-secondary text-xs mt-2" disabled={busy}
              onClick={() => { close(); onMakeDefault(); }}>Als Standard setzen</button>
          )}
        </div>
      </div>
    </span>
  );
}

/**
 * The services column of a certificate row: 10.9 — four protocol badges
 * (SMTP, IMAP, POP3, HTTPS) that are the switches of the certificate; an
 * assigned protocol shows what its ports really serve (served-certificate
 * probe). 10.9.2: in the row of a suggested certificate "Für IMAP verwenden" —
 * moves exactly the warning protocols it does not hold yet to it; the row whose
 * badge warns names the suggestion in the badge tooltip instead (no button that
 * moves its protocols elsewhere).
 */
export function CertServiceChips({ cert, allCerts }: {
  /** 10.9: `front` only on the row holding HTTPS (GET /admin/certificates) */
  cert:      LockableCert & { isActiveHttps: boolean; front?: FrontInfo | null };
  allCerts?: readonly LockableCert[];
}) {
  const { can } = usePermissions();
  const canWrite = can('servers', 'write');
  const { data } = useServedCert(can('servers', 'read'));
  const assign = useApplyFix();
  const toggle = useCertProtocolMutation();
  const sniToggle = useCertSniMutation();
  const t = useT() as Translate;
  const lang = useLanguageStore((s) => s.lang);
  // 10.8.2: the HTTPS chip follows the public HTTPS check when the server provides one;
  // 10.9.2: a trusted, valid holder stays green while another certificate serves the public name per SNI
  const holderTrusted = cert.type !== 'SELF_SIGNED' && !isStagingCert(cert) && isCertUsable(cert.status, cert.expiresAt);
  const chips = certServiceChips(cert, data)
    .map((c) => (c.service === 'HTTPS' ? publicHttpsChip(cert.id, data, t, lang, holderTrusted) ?? c : c));
  // 10.9: a proxy terminates HTTPS — every HTTPS badge names it; the row holding HTTPS warns that clients get the proxy's certificate
  const rowHint = cert.front?.hint?.key === 'front.https_assigned_but_proxy_answers' ? cert.front.hint : null;
  // 10.9.2: the fix button sits only in the row of the certificate the protocols move to
  const fixes = protocolFixes(data, allCerts);
  const badges = protocolBadges(cert, allCerts, chips, Date.now(), {
    byProxy: httpsByProxyText(reportFront(data), t),
    assignedWarning: rowHint ? renderProxyHint(rowHint, t, lang) : null,
    fixes,
    httpsNames: data?.httpsNames ?? [],
  });
  const fix = rowFix(cert.id, fixes);
  const onToggle = (b: ProtocolBadge) => {
    const value = b.state === 'off';
    sniToggle.mutate({ cert, changed: b.protocol, value, next: toggleProtocol(sniOf(cert), b.protocol, value) });
  };
  // "Als Standard setzen": the default-switch mutation with value true (toast and move as in the expanded row)
  const onMakeDefault = (b: ProtocolBadge) => toggle.mutate({
    cert, changed: b.protocol, value: true,
    next: toggleProtocol(protocolsOf(cert), b.protocol, true),
    previous: protocolHolder(allCerts, b.protocol, cert.id),
  });
  return (
    <div className="flex flex-wrap items-center gap-1">
      {badges.map((b) => (
        <ProtocolBadgeChip key={b.protocol} badge={b} interactive={canWrite} busy={toggle.isPending || sniToggle.isPending}
          onToggle={() => onToggle(b)} onMakeDefault={() => onMakeDefault(b)} />
      ))}
      {fix && (
        <Can area="servers" access="write">
          <button type="button" className="btn-secondary text-xs flex items-center gap-1 disabled:opacity-40"
            aria-label={fixActionText(fix)} title={fixActionText(fix)}
            disabled={assign.isPending} onClick={() => assign.mutate({ fix })}>
            {assign.isPending && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
            {fixButtonText(fix)}
          </button>
        </Can>
      )}
    </div>
  );
}
