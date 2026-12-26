import { useState } from 'react';
import { Loader2, Play } from 'lucide-react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/useT.js';
import { useAccessStore } from '../../store/access.js';
import { backupCapabilities } from '../../lib/permissions.js';
import { fill } from '../../lib/backupOverview.js';
import { Drawer } from './Drawer.js';
import { ACTION_BTN, useBackupUsers, useBackupWrite, useSchedules } from './shared.js';

type What = 'full' | 'user' | 'system';

/** "Sicherung starten": all mailboxes, one mailbox or the system. */
export function StartPanel({ onClose, onStarted }: { onClose: () => void; onStarted: () => void }) {
  const t = useT();
  const caps = backupCapabilities(useAccessStore((s) => s.areas), useAccessStore((s) => s.actions));
  const { data: users = [] } = useBackupUsers();
  const { data: schedules = [] } = useSchedules(caps.operations);
  // the API starts a system backup only through its schedule (run-now)
  const system = schedules.find((s) => s.scope === 'system' && s.enabled) ?? schedules.find((s) => s.scope === 'system');
  const [what, setWhat] = useState<What>(caps.manage ? 'full' : 'user');
  const [userId, setUserId] = useState('');
  const [format, setFormat] = useState('zip');
  const [caseReference, setCaseReference] = useState('');

  const start = useBackupWrite(async (_: void) => {
    if (what === 'full') {
      const r = await api.post<{ jobId: string }>('/admin/backups/full', {});
      return t('arx_bk_full_started').replace('{id}', r.jobId.slice(0, 8));
    }
    if (what === 'system') {
      await api.post(`/admin/backups/schedules/${system!.id}/run-now`, {});
      return t('bkp_started');
    }
    const ref = caseReference.trim();
    const r = await api.post<{ userEmail: string }>(`/admin/backups/mailbox/${userId}`, { format, ...(ref ? { caseReference: ref } : {}) });
    return t('arx_bk_mailbox_started').replace('{email}', r.userEmail);
  }, (text) => { onStarted(); return text; });

  const option = (id: What, label: string, hint: string, disabled = false) => (
    <label className={`flex items-start gap-3 rounded border px-3 py-2 ${what === id ? 'border-accent-fg bg-surface-2' : 'border-line'} ${disabled ? 'opacity-60' : 'cursor-pointer'}`}>
      <input type="radio" name="bk-what" className="mt-1 accent-accent" checked={what === id} disabled={disabled} onChange={() => setWhat(id)} />
      <span><span className="block text-sm font-medium text-fg">{label}</span><span className="block text-sm text-fg-muted">{hint}</span></span>
    </label>
  );

  return (
    <Drawer title={t('bkp_start')} width="md:w-[32rem]" onClose={onClose}>
      <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); start.mutate(); }}>
        <fieldset className="space-y-2">
          <legend className="field-label">{t('bkp_start_what')}</legend>
          {caps.manage && option('full', t('bkp_scope_full'), t('bkp_start_full_hint'))}
          {caps.mailboxData && option('user', t('bkp_scope_user'), t('arx_bk_mailbox_desc'))}
          {caps.manage && option('system', t('bkp_scope_system'),
            system ? fill(t('bkp_start_system_hint'), { name: system.name }) : t('bkp_start_system_none'), !system)}
        </fieldset>
        {what === 'user' && (
          <div className="space-y-3">
            <div>
              <label htmlFor="bk-mailbox-user" className="field-label">{t('arx_bk_mailbox')}</label>
              <select id="bk-mailbox-user" className="input" required value={userId} onChange={(e) => setUserId(e.target.value)}>
                <option value="">{t('arx_bk_please_choose')}</option>
                {users.map((u) => <option key={u.id} value={u.id}>{u.displayName ? `${u.displayName} — ${u.email}` : u.email}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor="bk-mailbox-format" className="field-label">{t('bk_col_format')}</label>
              <select id="bk-mailbox-format" className="input" value={format} onChange={(e) => setFormat(e.target.value)}>
                <option value="zip">{t('arx_bk_fmt_zip')}</option>
                <option value="mbox">{t('arx_bk_fmt_mbox')}</option>
              </select>
            </div>
            <div>
              <label htmlFor="bk-mailbox-case" className="field-label">{t('rte_case_reference')}</label>
              <input id="bk-mailbox-case" className="input" maxLength={100} value={caseReference} onChange={(e) => setCaseReference(e.target.value)} aria-describedby="bk-mailbox-case-hint" />
              <p id="bk-mailbox-case-hint" className="mt-1 text-xs text-fg-muted">{t('rte_case_reference_hint')}</p>
            </div>
          </div>
        )}
        <button type="submit" className={ACTION_BTN} disabled={start.isPending || (what === 'user' && !userId)}>
          {start.isPending ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
          {start.isPending ? t('arx_bk_starting') : t('bkp_start_go')}
        </button>
      </form>
    </Drawer>
  );
}
