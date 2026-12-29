/**
 * 9.3: what the mail ports (and, since w2b, the integrated HTTPS server) really serve.
 *
 * ServedCertWarning — banner (SSL/TLS page + dashboard) when a mail port serves
 *   a self-signed, name-mismatched or expired certificate, with "„X“ für IMAP
 *   verwenden" (10.9.2: moves only the warning mail protocols); also when
 *   the private key of a certificate in use cannot be read (w1), and when the
 *   integrated HTTPS server serves a wrong certificate (w2b).
 * CertServiceLine / CertServiceFacts — the protocols of a certificate row: quiet text in
 *   the list (warnings stay visible), per-port explanation in the opened row.
 * HttpsBannerItems / HttpsQuietLine — 10.8.2: the public HTTPS check + "Jetzt prüfen".
 * PartialCoverageInfo — 10.9.2: info line when a protocol certificate covers only
 *   imap.<domain> / smtp.<domain>, not the public host name.
 * 10.8.2: the HTTPS warning and the HTTPS chip follow the public HTTPS check
 *   (lib/publicHttps.ts) when the server provides it.
 */
import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import toast from 'react-hot-toast';
import { AlertTriangle, CheckCircle2, ChevronDown, HelpCircle, Info, Loader2, RefreshCw } from 'lucide-react';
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
  httpsNameRow, httpsNamesSummary, mailBannerFix, partialCoverageNotes, protocolBadges, protocolFixes, rowFix, unreadableKeyText, warningSummary, type AcmePrefill,
  type ProtocolFix, type ServedPort, type ServedReport, type UnreadableKeyCert,
} from '../lib/servedCert.js';
import {
  isCertUsable, isStagingCert, protocolBody, protocolMoveToast, type CertProtocol,
  type LockableCert, type ProtocolCert,
} from '../lib/mailProtocols.js';
import { servedProtocols } from '../lib/certGroups.js';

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
 * { services, https }) — the switches in the opened row of the SSL/TLS page.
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
 * (PUT { sniProtocols }) — opened row of the SSL/TLS page.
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

/** The public HTTPS check (10.8.2), the names of the mail domains (10.9.9) and "Jetzt prüfen". */
function useHttpsStatus() {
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
  const rows = (data?.httpsNames ?? []).map(httpsNameRow);
  return {
    data, t, rows,
    invalid: rows.filter((r) => r.invalid),
    // 10.9: front = what stands in front of CoreMail (standalone / passthrough: a neutral line; terminated: an
    // info box that replaces the "valid" line — the proxy's certificate is what clients see)
    line: publicHttpsLine(data, t, lang),
    front: frontStatus(data, t, lang),
    check,
  };
}

function CheckNowButton({ check, t }: { check: ReturnType<typeof useHttpsStatus>['check']; t: Translate }) {
  return (
    <Can area="servers" access="write">
      <button type="button" className="btn-secondary text-xs flex items-center gap-1 shrink-0 disabled:opacity-40"
        disabled={check.isPending} onClick={() => check.mutate()}>
        {check.isPending
          ? <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          : <RefreshCw size={14} aria-hidden="true" />}
        {t('https_check_now')}
      </button>
    </Can>
  );
}

function PublicLine({ line, front }: Pick<ReturnType<typeof useHttpsStatus>, 'line' | 'front'>) {
  const showLine = line && !(front?.kind === 'terminated' && line.kind === 'valid');
  const Icon = line?.kind === 'valid' ? CheckCircle2 : HelpCircle;
  return (
    <>
      {showLine && (
        <p role="status" className={`flex items-start gap-2 ${line.kind === 'valid' ? 'text-success-fg' : 'text-fg-muted'}`}>
          <Icon size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
          <span>{line.text}</span>
        </p>
      )}
      {front && front.kind !== 'terminated' && <p className="text-fg-muted">{front.text}</p>}
    </>
  );
}

function NameRows({ rows, total }: { rows: ReturnType<typeof useHttpsStatus>['rows']; total: number }) {
  return (
    <>
      <ul className="space-y-1">
        {rows.map((r) => (
          <li key={r.hostname} className="flex flex-wrap gap-x-2">
            <span className="font-mono break-all">{r.hostname}</span>
            <span><span aria-hidden="true">{r.mark} </span>{r.text}</span>
            <span>· {r.certName}</span>
          </li>
        ))}
      </ul>
      {total > rows.length && <p>{rows.length} von {total} geprüft (weitere folgen bei den nächsten Prüfungen)</p>}
    </>
  );
}

/**
 * The HTTPS messages that belong to the status banner: the proxy box and, with an invalid
 * name, the names list (10.25.0: only the invalid ones) with the public check.
 */
export function HttpsBannerItems() {
  const { data, t, rows, invalid, line, front, check } = useHttpsStatus();
  return (
    <>
      {front?.kind === 'terminated' && (
        <li>
          <div role="status" className="flex items-start gap-2 text-xs px-3 py-2 bg-info-bg border border-info-line rounded-lg text-info-fg">
            <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <div className="space-y-1">
              <p className="font-medium">{front.text}</p>
              <p>{front.mail}</p>
            </div>
          </div>
        </li>
      )}
      {invalid.length > 0 && (
        <li className="flex flex-wrap items-start gap-3 text-xs">
          <div className="flex-1 min-w-0 space-y-1">
            <PublicLine line={line} front={front} />
            <details open>
              <summary className="cursor-pointer font-medium">
                HTTPS-Namen: {invalid.length} von {rows.length} ohne gültiges Zertifikat{data?.httpsNames?.every((n) => n.outcome !== 'unverifiable') ? ' (die übrigen sind gültig)' : ''}
              </summary>
              <div className="mt-1 space-y-1"><NameRows rows={invalid} total={0} /></div>
              {(data?.httpsNamesTotal ?? 0) > rows.length && <p>{rows.length} von {data?.httpsNamesTotal} geprüft (weitere folgen bei den nächsten Prüfungen)</p>}
            </details>
          </div>
          <CheckNowButton check={check} t={t} />
        </li>
      )}
    </>
  );
}

/** Everything fine (or not verifiable): one quiet line; the names and the public certificate open below it. */
export function HttpsQuietLine() {
  const { data, t, rows, invalid, line, front, check } = useHttpsStatus();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  if (invalid.length > 0 || (!rows.length && !line && !front)) return null;
  const summary = httpsNamesSummary(data);
  const terminated = front?.kind === 'terminated';
  const [Icon, tone, text] = summary?.kind === 'ok'
    ? [CheckCircle2, 'text-success-fg', t(summary.count === 1 ? 'certg_names_ok_one' : 'certg_names_ok_many').replace('{n}', String(summary.count))] as const
    : summary
      ? [HelpCircle, 'text-fg-muted', t('certg_names_partial').replace('{valid}', String(summary.valid)).replace('{total}', String(summary.total))] as const
      : line && !(terminated && line.kind === 'valid')
        ? [line.kind === 'valid' ? CheckCircle2 : HelpCircle, line.kind === 'valid' ? 'text-success-fg' : 'text-fg-muted', line.text] as const
        : [null, 'text-fg-muted', ''] as const;
  const more = rows.length > 0 || (front !== null && !terminated);
  return (
    <div className="mb-4 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {text && (
          <p role="status" className={`flex min-w-0 items-start gap-2 ${tone}`}>
            {Icon && <Icon size={14} className="mt-0.5 shrink-0" aria-hidden="true" />}
            <span>{text}</span>
          </p>
        )}
        {more && (
          <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)}
            className="flex items-center gap-1 rounded text-fg-muted hover:text-fg outline-none focus-visible:ring-2 focus-visible:ring-accent-fg">
            {t(rows.length > 0 ? 'certg_names' : 'certg_details')}
            <ChevronDown size={14} aria-hidden="true" className={open ? 'rotate-180' : ''} />
          </button>
        )}
        <CheckNowButton check={check} t={t} />
      </div>
      {more && (
        <div id={panelId} hidden={!open} className="mt-2 space-y-2 rounded-lg border border-line px-3 py-2 text-fg-muted">
          <NameRows rows={rows} total={data?.httpsNamesTotal ?? 0} />
          {/* the public certificate (issuer, expiry) — the line above shows it already when there are no names */}
          {summary ? <PublicLine line={line} front={front} /> : front && !terminated && <p>{front.text}</p>}
        </div>
      )}
    </div>
  );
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
          ? <p className="text-xs">Passendes Zertifikat vorhanden: <span className="font-mono">{data.suggestedCert.name}</span> — in dessen Details für HTTPS einschalten.</p>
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

/**
 * Per protocol (SMTP, IMAP, POP3, HTTPS) of a certificate row: its state and explanation, from
 * what the ports really serve (served-certificate probe). 10.9.2: `fix` is set on the row of a
 * suggested certificate only — a row never offers to move its protocols elsewhere.
 */
function useCertBadges(cert: RowCert, allCerts: readonly RowCert[]) {
  const { can } = usePermissions();
  const { data } = useServedCert(can('servers', 'read'));
  const t = useT() as Translate;
  const lang = useLanguageStore((s) => s.lang);
  // 10.8.2: the HTTPS chip follows the public HTTPS check when the server provides one;
  // 10.9.2: a trusted, valid holder stays green while another certificate serves the public name per SNI
  const holderTrusted = cert.type !== 'SELF_SIGNED' && !isStagingCert(cert) && isCertUsable(cert.status, cert.expiresAt);
  const chips = certServiceChips(cert, data)
    .map((c) => (c.service === 'HTTPS' ? publicHttpsChip(cert.id, data, t, lang, holderTrusted) ?? c : c));
  // 10.9: a proxy terminates HTTPS — every HTTPS explanation names it; the row holding HTTPS warns that clients get the proxy's certificate
  const rowHint = cert.front?.hint?.key === 'front.https_assigned_but_proxy_answers' ? cert.front.hint : null;
  const fixes = protocolFixes(data, allCerts);
  const badges = protocolBadges(cert, allCerts, chips, Date.now(), {
    byProxy: httpsByProxyText(reportFront(data), t),
    assignedWarning: rowHint ? renderProxyHint(rowHint, t, lang) : null,
    fixes,
    httpsNames: data?.httpsNames ?? [],
  });
  return { badges, fix: rowFix(cert.id, fixes), t };
}

type RowCert = LockableCert & { domains: readonly string[]; isActiveHttps: boolean; front?: FrontInfo | null };

/**
 * The services of a certificate row as quiet text: the protocols it really serves. A warning
 * stays visible (icon, tone, explanation as title and accessible text) and opens the details.
 */
export function CertServiceLine({ cert, allCerts, onDetails }: {
  cert: RowCert; allCerts: readonly RowCert[]; onDetails: () => void;
}) {
  const { badges, fix, t } = useCertBadges(cert, allCerts);
  const assign = useApplyFix();
  const served = servedProtocols(cert, allCerts);
  const shown = badges.filter((b) => b.look === 'warning' || served.includes(b.protocol));
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
      <span className="flex flex-wrap items-center">
        {shown.length === 0 && <span className="text-fg-subtle">{t('certg_unused')}</span>}
        {shown.map((b, i) => (
          <span key={b.protocol} className="inline-flex items-center">
            {b.look === 'warning' ? (
              <button type="button" onClick={onDetails} title={b.lines.join('\n')} aria-label={b.lines.join('. ')}
                className="inline-flex items-center gap-1 rounded font-medium text-warning-fg outline-none focus-visible:ring-2 focus-visible:ring-accent-fg">
                <AlertTriangle size={14} aria-hidden="true" />{b.protocol}
              </button>
            ) : b.protocol}
            {i < shown.length - 1 && <span className="mr-1">,</span>}
          </span>
        ))}
      </span>
      {fix && (
        <Can area="servers" access="write">
          <button type="button" className="btn-secondary text-xs flex items-center gap-1 disabled:opacity-40"
            aria-label={fixActionText(fix)} title={fixActionText(fix)}
            disabled={assign.isPending} onClick={() => assign.mutate({ fix })}>
            {assign.isPending && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            {fixButtonText(fix)}
          </button>
        </Can>
      )}
    </div>
  );
}

/** Warning sign of a certificate for the closed line of its group: the explanation as title and accessible text. */
export function CertWarningSign({ cert, allCerts }: { cert: RowCert; allCerts: readonly RowCert[] }) {
  const text = useCertBadges(cert, allCerts).badges.filter((b) => b.look === 'warning').flatMap((b) => b.lines);
  if (text.length === 0) return null;
  return (
    <span title={text.join('\n')} className="text-warning-fg">
      <AlertTriangle size={14} aria-hidden="true" /><span className="sr-only">{text.join('. ')}</span>
    </span>
  );
}

const SERVICE_STATE = { ok: 'certg_svc_default', sni: 'certg_svc_sni', off: 'certg_svc_off', pending: 'certg_svc_pending' } as const;

/** Opened row: one line per protocol; only a warning explains itself. */
export function CertServiceFacts({ cert, allCerts }: { cert: RowCert; allCerts: readonly RowCert[] }) {
  const { badges, t } = useCertBadges(cert, allCerts);
  return (
    <div>
      <p className="text-xs text-fg-subtle mb-1">{t('certg_services')}</p>
      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
        {badges.map((b) => (
          <li key={b.protocol} className={b.look === 'warning' ? 'text-warning-fg' : 'text-fg-muted'}>
            <p className="flex items-center gap-1 font-medium">
              {b.look === 'warning' && <AlertTriangle size={14} aria-hidden="true" />}
              {b.look === 'warning' ? b.lines[0] : `${b.protocol}: ${t(SERVICE_STATE[b.look])}`}
            </p>
            {b.look === 'warning' && b.lines.slice(1).map((line) => <p key={line} className="break-words">{line}</p>)}
          </li>
        ))}
      </ul>
    </div>
  );
}
