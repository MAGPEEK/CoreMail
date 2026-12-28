import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, Eye, EyeOff, Wand2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { api } from '../api/client.js';
import { useT } from '../i18n/useT.js';
import { copyToClipboard } from '../utils/clipboard.js';
import { generatePassword, suggestedLength } from '../lib/passwordGen.js';

/** 10.25.0: password input of the mailbox dialogs with a generator; a generated password is shown and can be copied. */
export function PasswordField({ id, value, onChange, placeholder, autoFocus }: {
  id?: string; value: string; onChange: (v: string) => void; placeholder: string; autoFocus?: boolean;
}) {
  const t = useT();
  const [visible, setVisible] = useState(false);
  const [generated, setGenerated] = useState(false);
  // the public route: recipient admins cannot read /admin/settings
  const { data } = useQuery({
    queryKey: ['public-settings'], queryFn: () => api.get<{ minPasswordLength?: number }>('/admin/settings/public'), meta: { silentError: true },
  });
  return (
    <div>
      <div className="flex gap-2">
        <input id={id} type={visible ? 'text' : 'password'} className={`input w-full ${visible ? 'font-mono' : ''}`}
          placeholder={placeholder} aria-label={id ? undefined : placeholder} autoComplete="new-password" spellCheck={false} autoCapitalize="off" autoFocus={autoFocus}
          value={value} onChange={(e) => { setGenerated(false); onChange(e.target.value); }} />
        <button type="button" className="btn-secondary px-2.5" onClick={() => setVisible(!visible)}
          title={t(visible ? 'pwf_hide' : 'pwf_show')} aria-label={t(visible ? 'pwf_hide' : 'pwf_show')}>
          {visible ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>
        <button type="button" className="btn-secondary px-2.5 disabled:opacity-40" disabled={!value}
          onClick={() => { void copyToClipboard(value).then(() => toast.success(t('mpk_copied'))); }}
          title={t('mpk_copy')} aria-label={t('mpk_copy')}>
          <Copy size={15} />
        </button>
        <button type="button" className="btn-secondary flex items-center gap-1.5 whitespace-nowrap"
          onClick={() => { onChange(generatePassword(undefined, suggestedLength(data?.minPasswordLength))); setGenerated(true); setVisible(true); }}>
          <Wand2 size={15} /> {t('pwf_generate')}
        </button>
      </div>
      {generated && <p className="text-xs text-fg-muted mt-1">{t('pwf_once_hint')}</p>}
    </div>
  );
}
