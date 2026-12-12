/**
 * 10.4.2: dashboard card "Zertifikat einrichten" (replaces the setup wizard's
 * certificate step). GET /api/v1/admin/setup-state → certificateCard: shown
 * while no trusted certificate covers the public host name, only to roles that
 * may manage certificates (area servers, write). One button runs the
 * certificates page's Let's Encrypt flow and assigns the new certificate to
 * HTTPS as well (lib/certificateCard.ts); "Später" hides the card for everyone.
 *
 * 10.5: for a local / private host name (the setup wizard's mail.example.local,
 * a bare IP) there is no Let's Encrypt button — the card is "Eigene Domain
 * hinzufügen" with the three steps and a link to Domains (cardVariant()).
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, Globe, Loader2, ShieldAlert } from 'lucide-react';
import { api } from '../api/client.js';
import { usePermissions } from '../hooks/usePermissions.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { SERVED_CERT_QUERY_KEY } from './ServedCert.js';
import { cardHost, cardVariant, runCertificateCard, type CardPhase, type CardResult, type SetupState } from '../lib/certificateCard.js';
import { renderProxyHints, type Translate } from '../lib/proxyHints.js';
import { useLanguageStore } from '../store/language.js';

const QUERY_KEY = ['admin-setup-state'] as const;

const PHASE_TEXT: Partial<Record<CardPhase, TranslationKey>> = {
  preflight: 'dash_setup_cert_phase_preflight',
  ordering: 'dash_setup_cert_phase_ordering',
  waiting: 'dash_setup_cert_phase_waiting',
  activating: 'dash_setup_cert_phase_activating',
};

function CardFailure({ result }: { result: CardResult }) {
  const t = useT();
  const lang = useLanguageStore((s) => s.lang);
  if (result.kind === 'done') return null;
  // 10.9: what stands in front of CoreMail (proxy not forwarding, port 80 unreachable)
  const hintLines = result.kind === 'preflight-failed' ? renderProxyHints(result.hints, t as Translate, lang) : [];
  return (
    <div role="alert" className="mt-2 rounded-lg border border-danger-line bg-danger-bg px-3 py-2 text-xs text-danger-fg">
      {result.kind === 'preflight-failed' ? (
        <>
          <p className="font-medium">{t('dash_setup_cert_preflight_failed')}</p>
          {hintLines.length > 0 && (
            <ul className="mt-1 space-y-0.5">{hintLines.map((l) => <li key={l.text} className="break-words font-medium">{l.text}</li>)}</ul>
          )}
          <ul className="list-disc pl-5 mt-1 space-y-0.5">{result.problems.map((m) => <li key={m} className="break-words">{m}</li>)}</ul>
        </>
      ) : result.kind === 'timeout' ? (
        <p>{t('dash_setup_cert_timeout')}</p>
      ) : (
        <>
          <p className="font-medium">{t('dash_setup_cert_failed')}</p>
          {result.message && <p className="mt-1 break-words">{result.message}</p>}
        </>
      )}
      <Link to="/certificates" className="inline-block mt-1.5 underline underline-offset-2 font-medium">{t('dash_setup_cert_details')}</Link>
    </div>
  );
}

/** 10.5: the card for a local host name — add the real domain first. */
function AddDomainCard({ host, busy, onLater }: { host: string; busy: boolean; onLater: () => void }) {
  const t = useT();
  return (
    <section
      aria-labelledby="setup-cert-card-title"
      className="px-4 py-3 bg-info-bg border border-info-line rounded-xl flex flex-wrap sm:flex-nowrap items-start gap-3 text-sm text-info-fg"
    >
      <Globe size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
      <div className="flex-1 min-w-0">
        <h2 id="setup-cert-card-title" className="font-semibold">{t('dash_setup_domain_title')}</h2>
        <p className="text-xs mt-0.5 break-words">{t('dash_setup_domain_text').replace('{host}', host)}</p>
        <ol className="list-decimal pl-5 mt-1 space-y-0.5 text-xs">
          <li>{t('dash_setup_domain_step1')}</li>
          <li>{t('dash_setup_domain_step2')}</li>
          <li>{t('dash_setup_domain_step3')}</li>
        </ol>
      </div>
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <Link to="/domains" className="btn-primary text-xs">{t('dash_setup_domain_link')}</Link>
        <button type="button" onClick={onLater} disabled={busy} className="btn-secondary text-xs">
          {t('dash_setup_cert_later')}
        </button>
      </div>
    </section>
  );
}

export function CertificateSetupCard() {
  const t = useT();
  const { can } = usePermissions();
  const qc = useQueryClient();
  const allowed = can('servers', 'write');
  const [phase, setPhase] = useState<CardPhase>('idle');
  const [result, setResult] = useState<CardResult | null>(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const { data } = useQuery<SetupState>({
    queryKey: QUERY_KEY,
    queryFn: () => api.get<SetupState>('/admin/setup-state'),
    enabled: allowed,
    refetchInterval: 5 * 60_000,
    retry: false,
  });
  const dismiss = useMutation({
    mutationFn: () => api.post<SetupState>('/admin/setup-state/certificate-hint/dismiss', {}),
    onSuccess: (s) => { setPhase('idle'); setResult(null); qc.setQueryData(QUERY_KEY, s); },
  });

  const busy = phase === 'preflight' || phase === 'ordering' || phase === 'waiting' || phase === 'activating';
  // keep the card while a run is going or its outcome is shown
  // 10.9: a proxy terminates HTTPS in front of CoreMail — never offer the card then (the server hides it as well)
  if (!allowed || ((!data?.certificateCard || !!data?.httpsProvidedBy) && phase === 'idle')) return null;
  if (data && phase === 'idle' && cardVariant(data) === 'add-domain') {
    return <AddDomainCard host={cardHost(data)} busy={dismiss.isPending} onLater={() => dismiss.mutate()} />;
  }
  const host = data?.publicHostname ?? '';

  const start = async () => {
    setResult(null);
    const r = await runCertificateCard(api, {
      email: data?.acmeEmail ?? '',
      onPhase: (p) => { if (alive.current) setPhase(p); },
      alive: () => alive.current,
    });
    if (!alive.current) return;
    setResult(r);
    if (r.kind === 'done') {
      void qc.invalidateQueries({ queryKey: ['admin-certificates'] });
      setTimeout(() => void qc.invalidateQueries({ queryKey: SERVED_CERT_QUERY_KEY }), 2_000);
    }
  };

  const phaseKey = PHASE_TEXT[phase];
  return (
    <section
      aria-labelledby="setup-cert-card-title"
      className="px-4 py-3 bg-info-bg border border-info-line rounded-xl flex flex-wrap sm:flex-nowrap items-start gap-3 text-sm text-info-fg"
    >
      {phase === 'done'
        ? <CheckCircle2 size={16} className="shrink-0 mt-0.5" aria-hidden="true" />
        : <ShieldAlert size={16} className="shrink-0 mt-0.5" aria-hidden="true" />}
      <div className="flex-1 min-w-0">
        <h2 id="setup-cert-card-title" className="font-semibold">{t('dash_setup_cert_title')}</h2>
        <div aria-live="polite">
          {phase === 'done' ? (
            <p className="text-xs mt-0.5">{t('dash_setup_cert_done')}</p>
          ) : busy && phaseKey ? (
            <p className="text-xs mt-0.5 flex items-center gap-1.5">
              <Loader2 size={13} className="animate-spin" aria-hidden="true" />{t(phaseKey)}
            </p>
          ) : (
            <p className="text-xs mt-0.5">{t('dash_setup_cert_text').replace('{host}', host)}</p>
          )}
        </div>
        {phase === 'failed' && result && <CardFailure result={result} />}
      </div>
      {phase !== 'done' && (
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button type="button" onClick={() => void start()} disabled={busy || !host} className="btn-primary text-xs">
            {phase === 'failed' ? t('dash_setup_cert_retry') : t('dash_setup_cert_request').replace('{host}', host)}
          </button>
          <button
            type="button"
            onClick={() => dismiss.mutate()}
            disabled={busy || dismiss.isPending}
            className="btn-secondary text-xs"
          >
            {t('dash_setup_cert_later')}
          </button>
        </div>
      )}
    </section>
  );
}
