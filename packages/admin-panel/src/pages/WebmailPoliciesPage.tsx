/**
 * 9.4: Webmail-Richtlinien — the server level of the webmail policies
 * (modules, attachments, external images). Domains and mailboxes override
 * single values in their edit dialogs (components/WebmailPolicyEditor.tsx).
 */
import { WebmailPolicyEditor } from '../components/WebmailPolicyEditor.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { useT } from '../i18n/useT.js';

export function WebmailPoliciesPage() {
  const t = useT();
  return (
    <div className={`${PAGE_CLASS} space-y-4`}>
      <PageHeader titleKey="nav_webmail_policies" description={t('rcx_wp_intro')} />
      <div className="bg-surface border border-line rounded p-5">
        <WebmailPolicyEditor path="/admin/webmail-policies" area="servers" />
      </div>
    </div>
  );
}
