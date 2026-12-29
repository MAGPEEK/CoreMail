import { useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Copy, Fingerprint, Loader2 } from 'lucide-react';
import { api } from '../api/client.js';
import { Modal } from './Modal.js';
import { useT } from '../i18n/useT.js';
import { useUnsavedChanges } from '../hooks/useUnsavedChanges.js';
import { ApiError } from '../lib/errors.js';
import { webauthnAuthenticate, webauthnSupported } from '../lib/webauthn.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { EXPIRY_CHOICES, clientConfigJson, validTokenName, type McpSettingsView, type McpTokenMode } from '../lib/mcp.js';

type Method = 'password' | 'code' | 'passkey';
type Proof = { currentPassword?: string; mfaCode?: string; webauthnFlowId?: string; webauthnResponse?: unknown };

const focusOnMount = (el: HTMLElement | null) => el?.focus();

export function CopyButton({ text, label }: { text: string; label: string }) {
  const t = useT();
  return (
    <button
      type="button" aria-label={label} title={label}
      onClick={() => { copyToClipboard(text).then(() => toast.success(t('mcp_copied')), () => toast.error(t('mcp_copy_failed'))); }}
      className="p-2 rounded text-fg-subtle hover:text-accent-fg hover:bg-surface-2 shrink-0"
    >
      <Copy size={14} aria-hidden="true" />
    </button>
  );
}

interface Props {
  settings: McpSettingsView;
  onCreated: () => void;
  onClose: () => void;
}

/**
 * Creates a token and shows it once. Mounted only while open: the token lives in
 * this component's state alone (no mutation cache), so closing forgets it.
 */
export function McpTokenDialog({ settings, onCreated, onClose }: Props) {
  const t = useT();
  const [name, setName] = useState('');
  const [mode, setMode] = useState<McpTokenMode>('read');
  const [days, setDays] = useState(settings.limits.tokenDefaultDays);
  const [password, setPassword] = useState('');
  // admins without a password (passkey / SSO sign-in) answer with an authenticator code
  const [mfaCode, setMfaCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  useUnsavedChanges(token !== null);

  // fetched once per opening (rate-limited route); on failure the button is simply missing
  const { data: passkeys } = useQuery<{ ready?: boolean; passkeys: { kind: string }[] }>({
    queryKey: ['admin-mcp-passkeys'],
    queryFn: () => api.get('/auth/passkeys'),
    retry: false, staleTime: 0, refetchOnWindowFocus: false,
  });
  const passkeyUsable = webauthnSupported() && passkeys?.ready !== false
    && (passkeys?.passkeys.some((p) => p.kind === 'passkey') ?? false);

  const nameOk = validTokenName(name);

  const errorText = (err: unknown, method: Method): string => {
    const code = err instanceof ApiError ? err.code : undefined;
    if (code === 'REAUTH_FAILED' || (method === 'passkey' && !(err instanceof ApiError))) {
      return t(method === 'password' ? 'mcp_err_password' : method === 'code' ? 'mcp_err_code' : 'mcp_err_passkey');
    }
    if (code === 'REAUTH_LOCKED') return t('mcp_err_locked');
    if (code === 'TOKEN_LIMIT') return t('mcp_err_limit');
    return err instanceof Error ? err.message : String(err);
  };

  const create = async (method: Method) => {
    setBusy(true);
    setError(null);
    try {
      let proof: Proof;
      if (method === 'passkey') {
        const opts = await api.post<{ flowId: string; publicKey: unknown }>('/auth/passkeys/reauth/options', {});
        proof = { webauthnFlowId: opts.flowId, webauthnResponse: await webauthnAuthenticate(opts.publicKey) };
      } else {
        proof = { ...(password ? { currentPassword: password } : {}), ...(mfaCode ? { mfaCode } : {}) };
      }
      const r = await api.post<{ token: string }>('/admin/mcp/tokens', { name: name.trim(), mode, expiresInDays: days, ...proof });
      setToken(r.token);
      onCreated();
    } catch (err) {
      setError(errorText(err, method));
    } finally {
      setPassword('');
      setMfaCode('');
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (nameOk && !busy && (password || mfaCode)) void create(password ? 'password' : 'code');
  };

  // a running request or a shown token must not be lost by Escape or a click outside
  const locked = busy || token !== null;
  const config = token === null ? '' : clientConfigJson(settings.endpointUrl, token);

  return (
    <Modal
      onClose={() => { if (!locked) onClose(); }}
      closeOnBackdrop={!locked}
      labelledBy="mcp-dialog-title"
      className="bg-surface rounded-lg shadow-xl w-full max-w-md p-6"
    >
      <h2 id="mcp-dialog-title" className="text-base font-semibold text-fg mb-4">{t('mcp_token_create')}</h2>
      {token === null ? (
        <form className="space-y-4" onSubmit={submit}>
          <label className="block space-y-1 text-sm text-fg-muted">
            <span>{t('mcp_token_name')}</span>
            <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
            {name !== '' && !nameOk && <span className="block text-xs text-danger-fg">{t('mcp_name_invalid')}</span>}
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block space-y-1 text-sm text-fg-muted">
              <span>{t('mcp_token_mode')}</span>
              <select className="input" value={mode} onChange={(e) => setMode(e.target.value as McpTokenMode)}>
                <option value="read">{t('mcp_mode_read')}</option>
                <option value="write" disabled={!settings.canCreateWriteTokens}>{t('mcp_mode_write')}</option>
              </select>
            </label>
            <label className="block space-y-1 text-sm text-fg-muted">
              <span>{t('mcp_token_expiry')}</span>
              <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))}>
                {EXPIRY_CHOICES.filter((d) => d <= settings.limits.tokenMaxDays).map((d) => (
                  <option key={d} value={d}>{d} {t('mcp_days')}</option>
                ))}
              </select>
            </label>
          </div>
          {!settings.canCreateWriteTokens && <p className="text-xs text-fg-subtle">{t('mcp_write_not_allowed')}</p>}
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold text-fg mb-2">{t('mcp_confirm_with')}</legend>
            <label className="block space-y-1 text-sm text-fg-muted">
              <span>{t('mfa_setup_password')}</span>
              <input className="input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            <label className="block space-y-1 text-sm text-fg-muted">
              <span>{t('mcp_reauth_code')}</span>
              <input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={9} value={mfaCode} onChange={(e) => setMfaCode(e.target.value.trim())} />
            </label>
            {passkeyUsable && (
              <button type="button" className="btn-secondary" disabled={!nameOk || busy} onClick={() => void create('passkey')}>
                <Fingerprint size={14} aria-hidden="true" />{t('mcp_with_passkey')}
              </button>
            )}
          </fieldset>
          <p className="text-xs text-fg-subtle">{t('mcp_token_secret_hint')}</p>
          {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>{t('action_cancel')}</button>
            <button type="submit" className="btn-primary" disabled={!nameOk || !(password || mfaCode) || busy}>
              {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              {t('mcp_token_create')}
            </button>
          </div>
        </form>
      ) : (
        <div className="space-y-4">
          {/* the submit button is gone: focus the sentence, not "Done" — a repeated Enter must not close */}
          <p role="status" tabIndex={-1} ref={focusOnMount} className="text-sm text-fg !outline-none !ring-0">{t('mcp_token_created_hint')}</p>
          <div className="flex items-start gap-2">
            <code className="min-w-0 flex-1 font-mono text-xs text-fg bg-surface-2 border border-line rounded p-2 break-all">{token}</code>
            <CopyButton text={token} label={t('mcp_copy_token')} />
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-base font-semibold text-fg">{t('mcp_config_title')}</h3>
              <CopyButton text={config} label={t('mcp_copy_config')} />
            </div>
            <pre tabIndex={0} className="font-mono text-xs text-fg bg-surface-2 border border-line rounded p-2 overflow-x-auto">{config}</pre>
          </div>
          <div className="flex justify-end">
            <button type="button" className="btn-primary" onClick={onClose}>{t('mcp_done')}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}
