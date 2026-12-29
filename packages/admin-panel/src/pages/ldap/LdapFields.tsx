/** The sections of the LDAP connection form: server, service account, users, use and the collapsed rest. */
import { cloneElement, useId, type ReactElement, type ReactNode } from 'react';
import { NumberInput } from '../../components/NumberInput.js';
import { Toggle } from '../../components/Toggle.js';
import { useT } from '../../i18n/useT.js';
import type { TranslationKey } from '../../i18n/translations.js';
import { fill } from '../../lib/backupOverview.js';
import {
  intervalLabel, intervalOptions, passwordNeeded, withEncryption, type Encryption, type LdapConfig, type LdapForm, type LoginName,
  isLoopbackHost,
} from '../../lib/ldap.js';

const ENCRYPTIONS: Record<Encryption, TranslationKey> = { ldaps: 'ldp_enc_ldaps', starttls: 'ldp_enc_starttls', none: 'ldp_enc_none' };
const LOGIN_NAMES: Record<LoginName, TranslationKey> = {
  account: 'ldp_login_account', mail: 'ldp_login_mail', uid: 'ldp_login_uid', custom: 'ldp_login_custom',
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid gap-x-6 gap-y-3 border-t border-line px-4 py-5 first:border-t-0 md:grid-cols-[11rem_1fr]">
      <h3 id={id} className="text-base font-semibold text-fg">{title}</h3>
      <div className="min-w-0 max-w-2xl space-y-3">{children}</div>
    </section>
  );
}

/** Label, control and at most one line below it: the error, else the warning, else the hint. */
function Field({ label, hint, warning, error, children }: {
  label: string; hint?: string | false | undefined; warning?: string | false | undefined; error?: string | false | undefined;
  children: ReactElement<Record<string, unknown>>;
}) {
  const id = useId();
  const note = error || warning || hint;
  return (
    <div className="grid gap-x-4 gap-y-1 sm:grid-cols-[11rem_1fr] sm:items-start">
      <label htmlFor={id} className="text-sm text-fg-muted sm:pt-2">{label}</label>
      <div className="min-w-0">
        {cloneElement(children, { id, ...(error ? { 'aria-invalid': true } : {}), ...(note ? { 'aria-describedby': `${id}-note` } : {}) })}
        {note && (
          <p id={`${id}-note`} className={`mt-1 text-xs ${error ? 'text-danger-fg' : warning ? 'text-warning-fg' : 'text-fg-subtle'}`}>{note}</p>
        )}
      </div>
    </div>
  );
}

function SwitchField({ label, note, warn, active, onToggle }: { label: string; note?: string | false; warn?: boolean; active: boolean; onToggle: () => void }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <p className="text-sm text-fg-muted">{label}</p>
        {note && <p className={`text-xs ${warn ? 'text-warning-fg' : 'text-fg-subtle'}`}>{note}</p>}
      </div>
      <Toggle active={active} label={label} onToggle={onToggle} />
    </div>
  );
}

export function LdapFields({ stored, domains, form, onChange, invalid, testEmail, onTestEmail }: {
  /** null = a new connection for one of `domains`. */
  stored: LdapConfig | null;
  domains: { id: string; name: string }[];
  form: LdapForm;
  onChange: (f: LdapForm) => void;
  /** Fields to mark; empty until a save or test was tried. */
  invalid: ReadonlySet<keyof LdapForm>;
  testEmail: string;
  onTestEmail: (v: string) => void;
}) {
  const t = useT();
  const set = (change: Partial<LdapForm>) => onChange({ ...form, ...change });
  const text = (k: 'host' | 'bindDN' | 'userDN' | 'customFilter' | 'groupFilter' | 'baseDN' | 'attrEmail' | 'attrDisplayName' | 'attrUid', placeholder: string) => (
    <input type="text" className="input" autoComplete="off" spellCheck={false} autoCapitalize="off" value={form[k]} placeholder={placeholder}
      onChange={(e) => set({ [k]: e.target.value })} />
  );
  const required = (k: keyof LdapForm) => invalid.has(k) && t('ldp_required');
  const askPassword = passwordNeeded(stored, form);
  // an unencrypted connection is only offered where one is stored or chosen, and for a directory on this machine
  const encryptions: Encryption[] = (stored && !stored.ssl && !stored.startTls) || form.encryption === 'none' || isLoopbackHost(form.host) ? ['ldaps', 'starttls', 'none'] : ['ldaps', 'starttls'];

  return (
    <>
      <Section title={t('ldp_sec_server')}>
        {!stored && (
          <Field label={t('ldp_domain')} error={required('domainId')}>
            <select className="input" value={form.domainId} onChange={(e) => set({ domainId: e.target.value })}>
              <option value="">{t('ldp_domain_choose')}</option>
              {domains.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </Field>
        )}
        <Field label={t('ldp_host')} error={required('host')}>{text('host', 'dc.example.com')}</Field>
        <Field label={t('ldp_encryption')} warning={form.encryption === 'none' && !isLoopbackHost(form.host) && t(stored?.transportRefused ? 'ldp_enc_refused' : 'ldp_enc_warning')}>
          <select className="input" value={form.encryption} onChange={(e) => onChange(withEncryption(form, e.target.value as Encryption))}>
            {encryptions.map((m) => <option key={m} value={m}>{t(ENCRYPTIONS[m])}</option>)}
          </select>
        </Field>
        <Field label={t('ldp_port')} error={invalid.has('port') && t('ldp_port_invalid')}>
          <NumberInput className="input max-w-28" min={1} max={65535} value={form.port} onValueChange={(port) => set({ port })} />
        </Field>
      </Section>

      <Section title={t('ldp_sec_account')}>
        <Field label={t('ldp_bind_dn')} error={required('bindDN')}>{text('bindDN', 'CN=coremail,OU=Services,DC=example,DC=com')}</Field>
        <Field label={t('ldp_password')} warning={!!stored?.hasBindPassword && askPassword && !form.bindPassword && t('ldp_password_again')}
          error={invalid.has('bindPassword') && t(stored?.hasBindPassword ? 'ldp_password_again' : 'ldp_required')}>
          <input type="password" className="input" autoComplete="new-password" value={form.bindPassword}
            placeholder={askPassword ? '' : t('ldp_password_kept')} onChange={(e) => set({ bindPassword: e.target.value })} />
        </Field>
      </Section>

      <Section title={t('ldp_sec_users')}>
        <Field label={t('ldp_user_dn')} error={required('userDN')}>{text('userDN', 'OU=Users,DC=example,DC=com')}</Field>
        <Field label={t('ldp_login_name')}>
          <select className="input" value={form.loginName} onChange={(e) => set({ loginName: e.target.value as LoginName })}>
            {(Object.keys(LOGIN_NAMES) as LoginName[]).map((k) => <option key={k} value={k}>{t(LOGIN_NAMES[k])}</option>)}
          </select>
        </Field>
        {form.loginName === 'custom' && (
          <Field label={t('ldp_login_custom')} hint={t('ldp_filter_hint')} error={invalid.has('customFilter') && t('ldp_filter_invalid')}>
            {text('customFilter', '(sAMAccountName={{username}})')}
          </Field>
        )}
      </Section>

      <Section title={t('ldp_sec_usage')}>
        <Field label={t('ldp_login')}>
          <select className="input" value={form.enabled ? 'on' : 'off'} onChange={(e) => set({ enabled: e.target.value === 'on' })}>
            <option value="on">{t('ldp_on')}</option>
            <option value="off">{t('ldp_off')}</option>
          </select>
        </Field>
        <Field label={t('ldp_sync')} warning={form.syncEnabled && !form.enabled && t('ldp_sync_needs_login')}>
          <select className="input" value={form.syncEnabled ? form.syncIntervalMinutes : 'off'}
            onChange={(e) => set(e.target.value === 'off' ? { syncEnabled: false } : { syncEnabled: true, syncIntervalMinutes: Number(e.target.value) })}>
            {intervalOptions(stored?.syncIntervalMinutes ?? 1440).map((m) => {
              const { key, n } = intervalLabel(m);
              return <option key={m} value={m}>{fill(t(key), { n })}</option>;
            })}
            <option value="off">{t('ldp_off')}</option>
          </select>
        </Field>
      </Section>

      <details className="border-t border-line px-4 py-4">
        <summary className="cursor-pointer text-sm font-medium text-fg">
          {t('advanced_section')} <span className="ml-2 font-normal text-fg-muted">{t('ldp_advanced_list')}</span>
        </summary>
        <div className="mt-4 max-w-2xl space-y-3 md:ml-[12.5rem]">
          <Field label={t('ldp_attr_email')}>{text('attrEmail', 'mail')}</Field>
          <Field label={t('ldp_attr_name')}>{text('attrDisplayName', 'displayName')}</Field>
          <Field label={t('ldp_attr_uid')}>{text('attrUid', 'objectGUID')}</Field>
          <Field label={t('ldp_group_filter')} hint={t('ldp_group_filter_hint')}>
            {text('groupFilter', '(memberOf=CN=Mail,OU=Groups,DC=example,DC=com)')}
          </Field>
          <Field label={t('ldp_base_dn')}>{text('baseDN', t('ldp_base_dn_same'))}</Field>
          <SwitchField label={t('ldp_verify')} note={!form.tlsVerify && t('ldp_verify_off')} warn active={form.tlsVerify} onToggle={() => set({ tlsVerify: !form.tlsVerify })} />
          <Field label={t('ldp_ca')}>
            <textarea className="input font-mono text-xs" rows={3} spellCheck={false} placeholder="-----BEGIN CERTIFICATE-----" value={form.tlsCaCert}
              onChange={(e) => set({ tlsCaCert: e.target.value })} />
          </Field>
          <SwitchField label={t('ldp_takeover')} note={t('ldp_takeover_hint')} active={form.allowLocalTakeover}
            onToggle={() => set({ allowLocalTakeover: !form.allowLocalTakeover })} />
          <Field label={t('ldp_test_address')} hint={t('ldp_test_address_hint')}>
            <input type="email" className="input" autoComplete="off" placeholder="anna@example.com" value={testEmail} onChange={(e) => onTestEmail(e.target.value)} />
          </Field>
        </div>
      </details>
    </>
  );
}
