/**
 * Protocols & clients (/services): one row per protocol with its server-wide switch.
 * Rows open for their ports, the domains and mailboxes with own settings and rare options.
 * Each row has an anchor id (protocolAnchorId); old /services/<sub> links land there.
 */
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Loader2, MoreHorizontal, Plus } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { ActionMenu } from '../components/ActionMenu.js';
import { Can } from '../components/Can.js';
import { useConfirm } from '../components/ConfirmDialog.js';
import { Modal } from '../components/Modal.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { Toggle } from '../components/Toggle.js';
import { useT } from '../i18n/useT.js';
import type { TranslationKey } from '../i18n/translations.js';
import { errorMessage } from '../lib/errors.js';
import { listenerPayload, type ListenerForm } from '../lib/legacyClients.js';
import type { Protocol, ProtocolLevelView } from '../lib/protocolAccess.js';
import {
  HTTPS_PROTOCOLS, MAIL_PROTOCOLS, SMTP_INBOUND_ANCHOR, legacyServicesTarget, listenerSlug, overrideLink, protocolAnchorId, usualTls,
  type HttpsState, type ListenState, type ListenerService, type OverviewPort, type ProtocolOverview, type ProtocolOverviewRow,
} from '../lib/protocolOverview.js';
import { LoadError } from './backups/shared.js';

const OVERVIEW_KEY = ['protocol-overview'] as const;
const LISTENING_KEY = ['protocol-listening'] as const;
/** A changed port opens after a moment; a busy one is tried again for about 15 s (core net/listen.ts). */
const PORT_CHECKS_MS = [3_000, 18_000];
const SUBMISSION_PORTS = [465, 587];

const NAMES: Record<Protocol, TranslationKey> = {
  smtp: 'pcx_smtp', imap: 'proto_label_imap', pop3: 'proto_label_pop3', activesync: 'proto_label_activesync',
  jmap: 'proto_label_jmap', dav: 'proto_label_dav', webmail: 'proto_label_webmail', mapi: 'proto_label_mapi',
};
const SUBTITLES: Partial<Record<Protocol, TranslationKey>> = { activesync: 'pcx_sub_activesync', dav: 'pcx_sub_dav', mapi: 'pcx_sub_mapi' };

/** Text with its placeholders filled in. */
function useText() {
  const t = useT();
  return (key: TranslationKey, vars: Record<string, string | number>) =>
    Object.entries(vars).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), t(key));
}

const useListening = () => useQuery<Record<string, ListenState>>({
  queryKey: LISTENING_KEY, queryFn: () => api.get<Record<string, ListenState>>('/admin/services/listening'),
});

// ── Row ───────────────────────────────────────────────────────────────────────

function Row({ id, name, info, problem, toggle, children }: {
  id?: string; name: string; info?: ReactNode; problem?: string | null; toggle?: ReactNode;
  /** Content of the opened row; without it the row does not open. */
  children?: ReactNode;
}) {
  const { hash } = useLocation();
  const target = id !== undefined && hash === `#${id}`;
  const [open, setOpen] = useState(target);
  const panelId = useId();
  useEffect(() => { if (target) setOpen(true); }, [target]);
  const text = (
    <span className="grid min-w-0 flex-1 gap-x-4 break-words sm:grid-cols-2">
      <span className="text-sm text-fg">{name}</span>
      <span className="text-sm text-fg-muted">{info}</span>
      {problem && <span className="text-sm text-warning-fg sm:col-start-2">{problem}</span>}
    </span>
  );
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li id={id} tabIndex={-1} className="scroll-mt-4 focus:outline-none">
      <div className="flex min-h-12 items-center gap-2 px-2 py-1 sm:gap-3 sm:px-4">
        {children ? (
          <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}
            className="flex min-w-0 flex-1 items-center gap-2 rounded py-2 sm:gap-3 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-fg">
            <Chevron className="h-4 w-4 shrink-0 text-fg-subtle" aria-hidden="true" />
            {text}
          </button>
        ) : <div className="flex min-w-0 flex-1 items-center py-2 pl-6 sm:pl-7">{text}</div>}
        {toggle}
      </div>
      {children && <div id={panelId} hidden={!open} className="space-y-4 border-t border-line bg-surface-2 px-2 py-3 sm:pl-11 sm:pr-4">{open && children}</div>}
    </li>
  );
}

function Group({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="mt-6">
      <h2 className="mb-2 text-base font-semibold text-fg">{title}{note && <span className="ml-2 font-normal text-fg-muted">{note}</span>}</h2>
      <ul className="divide-y divide-line rounded border border-line bg-surface">{children}</ul>
    </section>
  );
}

const HTTPS_TLS_PATH = '/admin/services/https-tls';
const useOption = (path: string) => useQuery<Record<string, boolean>>({ queryKey: ['services-option', path], queryFn: () => api.get(path) });

/** A switch with a label and a short hint, for the rare options in an opened row. */
function Option({ label, hint, path, field }: { label: string; hint: string; path: string; field: string }) {
  const t = useT();
  const qc = useQueryClient();
  const { data, isError, refetch } = useOption(path);
  const save = useMutation({
    mutationFn: (next: boolean) => api.put<Record<string, boolean>>(path, { [field]: next }),
    onSuccess: (saved) => { qc.setQueryData(['services-option', path], saved); toast.success(t('pcx_saved')); },
    onError: (e) => toast.error(errorMessage(e)),
  });
  if (isError) return <LoadError onRetry={() => { void refetch(); }} />;
  const on = data?.[field] === true;
  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <p className="text-sm text-fg">{label}</p>
        <p className="text-xs text-fg-subtle">{hint}</p>
      </div>
      <Can area="servers" access="write">
        <Toggle active={on} label={label} disabled={!data || save.isPending} onToggle={() => save.mutate(!on)} />
      </Can>
    </div>
  );
}

// ── Ports ─────────────────────────────────────────────────────────────────────

function PortDialog({ service, port, saving, onSave, onClose }: {
  service: ListenerService; port?: OverviewPort; saving: boolean; onSave: (f: ListenerForm) => void; onClose: () => void;
}) {
  const t = useT();
  const text = useText();
  const id = useId();
  const [form, setForm] = useState<ListenerForm>({
    address: port?.address ?? '0.0.0.0', port: port ? String(port.port) : '', ssl: port?.ssl ?? false,
    allowLegacyTls: port?.allowLegacyTls ?? false,
  });
  const [encChosen, setEncChosen] = useState(false);
  const [more, setMore] = useState(form.address !== '0.0.0.0' || form.allowLegacyTls);
  const [tried, setTried] = useState(false);
  const number = /^\d{1,5}$/.test(form.port.trim()) ? Number(form.port) : 0;
  const portError = tried && (number < 1 || number > 65535);
  const addressError = tried && !form.address.trim();
  const usual = usualTls(number);
  const mode = (tls: boolean) => t(tls ? 'pcx_f_enc_tls' : 'pcx_f_enc_starttls');
  // a new port number brings its usual encryption, unless one was chosen here
  const ssl = encChosen || number === port?.port ? form.ssl : usual ?? form.ssl;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!form.address.trim()) setMore(true);
    if (number < 1 || number > 65535 || !form.address.trim()) return;
    onSave({ ...form, ssl });
  };
  return (
    <Modal onClose={onClose} labelledBy={`${id}-title`} closeOnBackdrop={false} className="w-full max-w-md rounded-lg bg-surface p-6 shadow-xl">
      <form onSubmit={submit} noValidate>
        <h2 id={`${id}-title`} className="mb-4 text-base font-semibold text-fg">{port ? text('pcx_port_edit_title', { port: port.port }) : t('pcx_port_add')}</h2>
        <div className="space-y-4">
          <div>
            <label htmlFor={`${id}-port`} className="mb-1 block text-sm text-fg">{t('pcx_f_port')}</label>
            <input id={`${id}-port`} type="text" inputMode="numeric" autoComplete="off" className="input w-28" value={form.port}
              aria-invalid={portError} aria-describedby={`${id}-port-hint`} onChange={(e) => setForm({ ...form, port: e.target.value })} />
            <div id={`${id}-port-hint`} className="mt-1 text-xs text-fg-subtle">
              {portError ? <p role="alert" className="text-danger-fg">{t('pcx_f_port_invalid')}</p> : (
                <>
                  {service === 'SMTP_RECEIVE' && <p>{t('pcx_f_port_smtp')}</p>}
                  {usual === null && number > 0 && <p>{t('pcx_f_port_open')}</p>}
                </>
              )}
            </div>
          </div>
          <div>
            <label htmlFor={`${id}-enc`} className="mb-1 block text-sm text-fg">{t('pcx_f_enc')}</label>
            <select id={`${id}-enc`} className="input w-full" value={ssl ? 'tls' : 'starttls'} aria-describedby={`${id}-enc-note`}
              onChange={(e) => { setEncChosen(true); setForm({ ...form, ssl: e.target.value === 'tls' }); }}>
              <option value="tls">{mode(true)}</option>
              <option value="starttls">{mode(false)}</option>
            </select>
            <p id={`${id}-enc-note`} role="status" className="mt-1 text-xs text-warning-fg">
              {usual !== null && usual !== ssl && text('pcx_f_enc_unusual', { port: number, mode: mode(usual) })}
            </p>
          </div>
          <details open={more} onToggle={(e) => setMore(e.currentTarget.open)}>
            <summary className="cursor-pointer text-sm text-accent-fg">{t('pcx_f_more')}</summary>
            <div className="mt-3 space-y-4">
              <div>
                <label htmlFor={`${id}-address`} className="mb-1 block text-sm text-fg">{t('pcx_f_address')}</label>
                <input id={`${id}-address`} type="text" autoComplete="off" className="input w-full" value={form.address}
                  aria-invalid={addressError} aria-describedby={`${id}-address-hint`} onChange={(e) => setForm({ ...form, address: e.target.value })} />
                <p id={`${id}-address-hint`} className={`mt-1 text-xs ${addressError ? 'text-danger-fg' : 'text-fg-subtle'}`}>
                  {t(addressError ? 'pcx_f_address_invalid' : 'pcx_f_address_hint')}
                </p>
              </div>
              <div className="flex items-center justify-between gap-4">
                <div>
                  <p className="text-sm text-fg">{t('pcx_legacy')}</p>
                  <p className="text-xs text-fg-subtle">{t('pcx_legacy_hint')}</p>
                </div>
                <Toggle active={form.allowLegacyTls} label={t('pcx_legacy')} onToggle={() => setForm({ ...form, allowLegacyTls: !form.allowLegacyTls })} />
              </div>
            </div>
          </details>
          {port?.active && <p className="text-xs text-fg-subtle">{t('pcx_f_reconnect')}</p>}
        </div>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={onClose}>{t('action_cancel')}</button>
          <button type="submit" className="btn-primary disabled:opacity-50" disabled={saving}>{t('action_save')}</button>
        </div>
      </form>
    </Modal>
  );
}

function Ports({ ports, service, inbound = false }: { ports: OverviewPort[]; service: ListenerService; inbound?: boolean }) {
  const t = useT();
  const text = useText();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const { data: listening } = useListening();
  const [dialog, setDialog] = useState<'add' | OverviewPort | null>(null);

  const write = useMutation({
    mutationFn: ({ run }: { run: () => Promise<unknown>; done: string }) => run(),
    onSuccess: (_r, { done }) => {
      setDialog(null);
      toast.success(done);
      void qc.invalidateQueries({ queryKey: OVERVIEW_KEY });
      // what was measured before the change no longer counts
      void qc.cancelQueries({ queryKey: LISTENING_KEY });
      qc.setQueryData(LISTENING_KEY, {});
      for (const ms of PORT_CHECKS_MS) setTimeout(() => { void qc.invalidateQueries({ queryKey: LISTENING_KEY }); }, ms);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const lost = (p: OverviewPort) => t(!inbound ? 'pcx_port_gone' : p.port === 25 ? 'pcx_port_gone_25' : 'pcx_port_gone_inbound');
  const save = async (f: ListenerForm) => {
    const body = listenerPayload(f);
    const old = dialog === 'add' ? null : dialog;
    if (old?.active && old.port !== body.port && !(await confirm({
      title: text('pcx_port_move_title', { port: old.port, next: body.port }),
      message: [
        lost(old),
        ...(service === 'SMTP_RECEIVE' && !inbound && !SUBMISSION_PORTS.includes(body.port) ? [text('pcx_port_leaves_smtp', { next: body.port })] : []),
      ].join(' '),
      confirmLabel: t('pcx_port_move_confirm'),
    }))) return;
    write.mutate({
      run: () => (old ? api.put(`/admin/services/listeners/${old.id}`, body) : api.post(`/admin/services/listeners/${listenerSlug(service)}`, body)),
      done: text('pcx_port_saved', { port: body.port }),
    });
  };
  const toggle = async (p: OverviewPort) => {
    if (p.active && !(await confirm({ title: text('pcx_port_off_title', { port: p.port }), message: lost(p), confirmLabel: t('pcx_off_confirm') }))) return;
    write.mutate({ run: () => api.patch(`/admin/services/listeners/${p.id}/toggle`, { active: !p.active }), done: text('pcx_port_saved', { port: p.port }) });
  };
  const remove = async (p: OverviewPort) => {
    if (!(await confirm({ title: text('pcx_port_delete_title', { port: p.port }), ...(p.active ? { message: lost(p) } : {}), confirmLabel: t('pcx_port_delete') }))) return;
    write.mutate({ run: () => api.delete(`/admin/services/listeners/${p.id}`), done: text('pcx_port_deleted', { port: p.port }) });
  };

  return (
    <div>
      <ul>
        {ports.map((p) => {
          const state = p.active ? listening?.[p.id] : undefined;
          return (
            <li key={p.id} className="flex min-h-10 items-center gap-2 sm:gap-3">
              <div className="min-w-0 flex-1 text-sm">
                <span className="inline-block w-16 tabular-nums text-fg">{p.port}</span>
                <span className="text-fg-muted">
                  {[p.ssl ? 'TLS' : 'STARTTLS', ...(p.address === '0.0.0.0' ? [] : [p.address])].join(' · ')}
                </span>
                {p.allowLegacyTls && <span className="ml-2 text-warning-fg">{t('pcx_legacy_on')}</span>}
                {state === 'closed' && <p className="text-warning-fg">{text('pcx_port_closed', { port: p.port })}</p>}
                {state === 'fallback' && <p className="text-warning-fg">{t('pcx_port_fallback')}</p>}
              </div>
              <Can area="servers" access="write" mode="hide">
                <ActionMenu label={text('pcx_port_menu', { port: p.port })} className="btn-icon p-1.5" items={[
                  { label: t('pcx_port_edit'), onSelect: () => setDialog(p) },
                  { label: t('pcx_port_delete'), danger: true, onSelect: () => { void remove(p); } },
                ]}>
                  <MoreHorizontal size={16} aria-hidden="true" />
                </ActionMenu>
              </Can>
              <Can area="servers" access="write">
                <Toggle active={p.active} label={text('pcx_port_switch', { port: p.port })} disabled={write.isPending} onToggle={() => { void toggle(p); }} />
              </Can>
            </li>
          );
        })}
      </ul>
      <Can area="servers" access="write" mode="hide">
        <button type="button" onClick={() => setDialog('add')} className="flex min-h-8 items-center gap-1.5 text-sm text-accent-fg hover:underline">
          <Plus size={14} aria-hidden="true" /> {t('pcx_port_add')}
        </button>
      </Can>
      {dialog && (
        <PortDialog service={service} {...(dialog === 'add' ? {} : { port: dialog })} saving={write.isPending} onSave={(f) => { void save(f); }} onClose={() => setDialog(null)} />
      )}
    </div>
  );
}

/** "143, 993" and the first problem of the active ports. */
function usePortSummary() {
  const text = useText();
  const { data: listening } = useListening();
  return (ports: OverviewPort[], none: TranslationKey | null) => {
    const active = ports.filter((p) => p.active);
    const closed = active.filter((p) => listening?.[p.id] === 'closed').map((p) => p.port);
    const fallback = active.filter((p) => listening?.[p.id] === 'fallback').map((p) => p.port);
    return {
      info: [...new Set(active.map((p) => p.port))].sort((a, b) => a - b).join(', '),
      problem: closed.length ? text('pcx_port_closed', { port: closed.join(', ') })
        : fallback.length ? text('pcx_port_fallback_row', { port: fallback.join(', ') }) : active.length === 0 && none ? text(none, {}) : null,
    };
  };
}

// ── Protocol ──────────────────────────────────────────────────────────────────

/** Domains and mailboxes that keep their own value whatever the switch says. */
function OwnSettings({ row, count }: { row: ProtocolOverviewRow; count: (domains: number, users: number) => string }) {
  const t = useT();
  const text = useText();
  const groups = (['domains', 'users'] as const).map((level) => ({ level, g: row.overrides[level] })).filter(({ g }) => g.total > 0);
  return (
    <div className="text-sm">
      <p className="text-fg">{t('pcx_own')}</p>
      <ul className="mt-1 space-y-1">
        {groups.flatMap(({ level, g }) => (g.namesHidden
          ? [<li key={level} className="text-fg-muted">{text('pcx_own_hidden', { list: level === 'domains' ? count(g.total, 0) : count(0, g.total) })}</li>]
          : [
            ...g.entries.map((e) => (
              <li key={e.id}>
                <Link to={overrideLink(level, e.name)} className="break-all text-accent-fg hover:underline">{e.name}</Link>
                <span className="text-fg-muted">: {t(e.setting === 'on' ? 'proto_state_on' : 'proto_state_off')}</span>
              </li>
            )),
            ...(g.total > g.entries.length ? [<li key={`${level}-more`} className="text-fg-muted">{text('pcx_more', { n: g.total - g.entries.length })}</li>] : []),
          ]))}
      </ul>
    </div>
  );
}

function ProtocolRow({ row }: { row: ProtocolOverviewRow }) {
  const t = useT();
  const text = useText();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const portSummary = usePortSummary();
  const { protocol, overrides, listenerService } = row;
  const name = t(NAMES[protocol]);
  const on = row.server === 'on';
  const save = useMutation({
    mutationFn: (next: 'on' | 'off') => api.put<ProtocolLevelView>('/admin/protocol-access', { [protocol]: next }),
    onSuccess: (view) => {
      qc.setQueryData(['protocol-access', '/admin/protocol-access'], view);
      void qc.invalidateQueries({ queryKey: OVERVIEW_KEY });
      void qc.invalidateQueries({ queryKey: ['protocol-access'] });
      toast.success(text('pcx_access_saved', { name, n: view.changedUsers ?? 0 }));
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const toggle = async () => {
    if (on && !(await confirm({
      title: text('pcx_off_title', { name }),
      message: t(protocol === 'webmail' ? 'mox_webmail_off_message' : 'pcx_off_message'),
      confirmLabel: t('pcx_off_confirm'),
    }))) return;
    save.mutate(on ? 'off' : 'on');
  };

  const count = (domains: number, users: number) => [
    ...(domains ? [domains === 1 ? t('pcx_domain_one') : text('pcx_domain_many', { n: domains })] : []),
    ...(users ? [users === 1 ? t('pcx_user_one') : text('pcx_user_many', { n: users })] : []),
  ].join(', ');
  const differing = count(overrides.domains.differing, overrides.users.differing);
  const ports = listenerService ? portSummary(row.ports, row.enabledAnywhere ? 'pcx_no_port' : null) : null;
  const subtitle = SUBTITLES[protocol];
  const info = [
    ...(ports?.info ? [ports.info] : subtitle ? [t(subtitle)] : []),
    ...(differing ? [text('pcx_differs', { list: differing })] : []),
  ].join(' · ');
  const own = overrides.domains.total + overrides.users.total > 0;
  return (
    <Row id={protocolAnchorId(protocol)} name={name} info={info}
      problem={ports?.problem ?? (row.warnings.some((w) => w.code === 'mapi-https') ? t('pcx_mapi_https') : null)}
      toggle={(
        <Can area="servers" access="write">
          <Toggle active={on} label={text('pcx_access', { name })} disabled={save.isPending} onToggle={() => { void toggle(); }} />
        </Can>
      )}>
      {(listenerService || own) && (
        <>
          {listenerService && <Ports ports={row.ports} service={listenerService} />}
          {protocol === 'imap' && <Option label={t('pcx_dots')} hint={t('pcx_dots_hint')} path="/admin/services/imap-namespaces" field="sharedDotDelimiter" />}
          {own && <OwnSettings row={row} count={count} />}
        </>
      )}
    </Row>
  );
}

// ── Server ────────────────────────────────────────────────────────────────────

function InboundRow({ ports }: { ports: OverviewPort[] }) {
  const t = useT();
  const { info, problem } = usePortSummary()(ports, 'pcx_no_port_inbound');
  return (
    <Row id={SMTP_INBOUND_ANCHOR} name={t('pcx_inbound')} info={info} problem={problem} toggle={<span className="w-11" />}>
      <Ports ports={ports} service="SMTP_RECEIVE" inbound />
    </Row>
  );
}

function HttpsRow({ https }: { https: HttpsState }) {
  const t = useT();
  const { data: tls } = useOption(HTTPS_TLS_PATH);
  return (
    <Row name="HTTPS" info={`${https.port} · ${t(https.active ? 'pcx_https_versions' : 'pcx_https_off')}`}
      problem={tls?.['allowLegacyTls'] ? t('pcx_legacy_on') : null} toggle={<span className="w-11" />}>
      <p className="text-sm text-fg-muted">
        {t('pcx_https_cert')}: <Link to="/certificates" className="text-accent-fg hover:underline">{https.cert?.name ?? t('pcx_https_cert_none')}</Link>
      </p>
      <Option label={t('pcx_legacy')} hint={t('pcx_legacy_hint')} path={HTTPS_TLS_PATH} field="allowLegacyTls" />
    </Row>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

/** Old sub-page links (/services/imap, /services/smtp-receive, …) → the row on this page. */
export function ServicesLegacyRedirect() {
  const { sub } = useParams();
  return <Navigate to={legacyServicesTarget(sub)} replace />;
}

/** Scrolls to and focuses the row named by the URL hash (/services#protocol-imap) once the page has loaded. */
function useAnchorFocus(ready: boolean): void {
  const { hash } = useLocation();
  useEffect(() => {
    if (!ready || hash.length < 2) return;
    const el = document.getElementById(decodeURIComponent(hash.slice(1)));
    if (!el) return;
    el.scrollIntoView({ block: 'start' });
    el.focus({ preventScroll: true });
  }, [ready, hash]);
}

export function ServicesPage() {
  const t = useT();
  const text = useText();
  const { data, isError, refetch } = useQuery<ProtocolOverview>({
    queryKey: OVERVIEW_KEY, queryFn: () => api.get<ProtocolOverview>('/admin/protocol-access/overview'),
  });
  useAnchorFocus(data !== undefined);
  const rows = (list: readonly Protocol[]) =>
    list.flatMap((p) => data!.protocols.filter((r) => r.protocol === p)).map((r) => <ProtocolRow key={r.protocol} row={r} />);
  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_services" description={t('pcx_intro')} />
      {!data ? (isError ? <LoadError onRetry={() => { void refetch(); }} />
        : <p className="flex justify-center p-8 text-fg-subtle"><Loader2 size={16} className="animate-spin" aria-label={t('dt_loading')} /></p>) : (
        <>
          <Group title={t('pcx_group_mail')}>{rows(MAIL_PROTOCOLS)}</Group>
          <Group title={t('pcx_group_https')} note={text(data.https.active ? 'pcx_via_https' : 'pcx_via_http', { port: data.https.port })}>{rows(HTTPS_PROTOCOLS)}</Group>
          <Group title={t('pcx_group_server')}>
            <InboundRow ports={data.smtpInbound.ports} />
            <HttpsRow https={data.https} />
          </Group>
        </>
      )}
    </div>
  );
}
