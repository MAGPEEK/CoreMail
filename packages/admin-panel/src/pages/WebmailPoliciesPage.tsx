/** Webmail policies, server level. Domains and mailboxes override single values in their edit dialogs. */
import { WebmailPolicyEditor } from '../components/WebmailPolicyEditor.js';
import { PageHeader, PAGE_CLASS } from '../components/PageHeader.js';
import { useT } from '../i18n/useT.js';

export function WebmailPoliciesPage() {
  const t = useT();
  return (
    <div className={PAGE_CLASS}>
      <PageHeader titleKey="nav_webmail_policies" description={t('wp_intro')} />
      <WebmailPolicyEditor path="/admin/webmail-policies" area="servers" />
    </div>
  );
}
