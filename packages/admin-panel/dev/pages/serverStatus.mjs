/** Mock answers of the server status page (12.6.0); undefined = not handled here. `path` starts after /api/v1. */
let settings = {
  publicHostname: 'mail.example.test', useHttps: true, httpPort: 443, jmapEnabled: true,
  owaUrl: 'https://mail.example.test/', easUrl: 'https://mail.example.test/Microsoft-Server-ActiveSync',
  autodiscoverBase: 'https://autodiscover.example.test',
};

const up = (name, ports = '—') => ({ name, ports, status: 'up' });

// IMAP 993 down, POP3 switched off, virus scanner not set up
const services = [
  up('api-gateway', '3000'), up('smtp-server', '25/465/587'),
  { name: 'imap-server', ports: '143/993', status: 'down', downPorts: [993] },
  { name: 'pop3-server', ports: '—', status: 'unknown', state: 'off' },
  up('security-filter'), up('rspamd'), { name: 'clamav', ports: '—', status: 'unknown', state: 'absent' },
  up('public-https', '443'), up('activesync'), up('caldav-server'), up('mapi-server'), up('jmap-server'), up('autodiscover'),
  up('auth-service'), up('backup-service'),
];

export function serverStatusMock(method, path, body) {
  if (path === '/admin/servers/health') {
    return {
      checkedAt: new Date().toISOString(), services,
      dependencies: [up('PostgreSQL'), up('Redis'), { ...up('Object storage'), driver: 'filesystem' }],
    };
  }
  if (path === '/admin/servers/settings') {
    if (method === 'PUT') settings = { ...settings, ...body };
    return settings;
  }
  if (path === '/admin/servers/settings/derive') return { ...settings, ...body };
  if (path === '/admin/servers/restart') {
    return method === 'POST'
      ? { restarting: true, expectedDowntimeSeconds: 30 }
      : { available: true, expectedDowntimeSeconds: 30, cooldownSeconds: 120 };
  }
  return undefined;
}
