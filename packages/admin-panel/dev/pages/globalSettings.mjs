/** Mock answers of the global settings page (12.6.0); undefined = not handled here. `path` starts after /api/v1. */
const settings = {
  orgName: 'MailServer', adminEmail: '', minPasswordLength: 9, inactivityTimeoutMinutes: 45, auditLogEnabled: true, mailboxAccessAuditEnabled: true,
  systemLogRetentionDays: 0, mailFlowRetentionDays: 0, dnsblHitRetentionDays: 0, auditLogRetentionDays: 0, mailboxAccessAuditRetentionDays: 180,
  apiRateLimitEnabled: true, apiRateLimitWindowMin: 15, apiRateLimitPerIp: 500, apiRateLimitPerUser: 3000, apiRateLimitEnvOverrides: ['apiRateLimitPerIp'],
  maintenanceMode: false, maintenanceMessage: 'Wir sind bald wieder da.',
};

export function globalSettingsMock(method, path, body) {
  if (path === '/admin/settings/public' || (path === '/admin/settings' && method === 'GET')) return { ...settings };
  if (method === 'PUT' && ['org', 'security', 'maintenance'].some((s) => path === `/admin/settings/${s}`)) return { ...Object.assign(settings, body) };
  return undefined;
}
