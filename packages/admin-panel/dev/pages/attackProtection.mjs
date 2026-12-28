/**
 * Mock answers of the attack protection page (12.6.0); undefined = not handled here. `path` starts after /api/v1.
 * MOCK_ATTACK=empty: nothing blocked and no recipient; =down: the lists and settings fail to load.
 * Unlocking 192.0.2.50 leaves it covered by 192.0.2.0/24, unlocking 198.51.100.9 fails in part.
 */
const MODE = process.env.MOCK_ATTACK;
const API = '/admin/security/protection';
const days = (n) => new Date(Date.now() + n * 86_400_000).toISOString();
const error = (status, code, text) => ({ __status: status, error: text, code });

const lock = (scope, id, over) => ({
  scope, id, ip: scope === 'ip' ? id : null, country: null, account: null, remainingSec: 540, strikes: 1, failures: 50,
  protocol: 'imap', lockedAt: days(0), lockSec: 900, locksInWindow: 1, exempt: false, ...over,
});
const rule = (kind, cidr, over) => ({
  id: `ap-${kind}-${cidr}`, kind, cidr, country: null, note: '', auto: false, expiresAt: null, createdBy: 'admin@example.test',
  createdAt: days(-3), expired: false, exempt: false, ...over,
});

const state = {
  locks: MODE === 'empty' ? [] : [
    lock('ip', '203.0.113.7', { country: 'NL' }),
    lock('ip', '192.0.2.50', { country: 'DE', remainingSec: 4000, protocol: 'smtp' }),
    lock('ip', '198.51.100.9', { remainingSec: 700 }),
    lock('account', 'a1'.repeat(16), { account: 'anna@example.test', ip: '198.51.100.4', failures: 10, protocol: 'web', remainingSec: 240 }),
  ],
  rules: MODE === 'empty' ? [] : [
    rule('BLOCK', '192.0.2.0/24', { note: 'Spam' }),
    rule('BLOCK', '198.51.100.9/32', { auto: true, createdBy: null, expiresAt: days(1) }),
    rule('BLOCK', '2001:db8:1:2::/64', { exempt: true }),
    rule('BLOCK', '192.0.2.99/32', { expired: true, expiresAt: days(-1) }),
    rule('ALLOW', '198.51.100.20/32', { note: 'Office', country: 'DE' }),
    rule('ALLOW', '2001:db8:1::/48'),
  ],
  settings: { notifyEnabled: true, notifyRecipient: '', failureAlertThreshold: 200, autoBlockEnabled: true, autoBlockThreshold: 3, autoBlockDays: 30 },
};

const settingsView = () => {
  const s = state.settings;
  const steps = [1, 7].map((d) => (s.autoBlockDays > 0 ? Math.min(d, s.autoBlockDays) : d));
  return {
    ...s,
    effectiveRecipients: s.notifyRecipient ? [s.notifyRecipient] : MODE === 'empty' ? [] : ['admin@example.test'],
    limits: { failureAlertThreshold: { min: 0, max: 100_000 }, autoBlockThreshold: { min: 2, max: 50 }, autoBlockDays: { min: 0, max: 3650 } },
    lockLimits: { ip: { maxFailures: 50, windowSec: 900 }, account: { maxFailures: 10, windowSec: 900 } },
    autoBlockSteps: [...new Set([...steps, s.autoBlockDays])], repeatWindowDays: 7, failureWindowSec: 900,
  };
};

function addRule({ kind, cidr, note, expiresInDays, confirmOwnIp }) {
  if (!/^[\da-f.:]+(\/\d+)?$/i.test(cidr) || !/[.:]/.test(cidr)) return error(400, 'INVALID_CIDR', 'Keine gültige IP-Adresse');
  const full = cidr.includes('/') ? cidr : `${cidr}/${cidr.includes(':') ? 128 : 32}`;
  if (Number(full.split('/')[1]) < (full.includes(':') ? 16 : 8)) return error(400, 'TOO_BROAD', 'Bereich zu groß');
  if (kind === 'BLOCK' && full === '198.51.100.77/32' && !confirmOwnIp) return error(409, 'BLOCKS_OWN_IP', 'Eigene IP-Adresse');
  if (state.rules.some((r) => r.kind === kind && r.cidr === full && !r.expired)) return error(409, 'DUPLICATE', 'Steht bereits in der Liste');
  const row = rule(kind, full, { note, expiresAt: expiresInDays ? days(expiresInDays) : null, createdAt: days(0) });
  state.rules = [row, ...state.rules.filter((r) => r.id !== row.id)];
  return row;
}

export function attackProtectionMock(method, path, body) {
  if (path === '/admin/security/attacks/summary' && MODE !== 'empty') return undefined;
  if (path === '/admin/security/attacks/summary') return { total24h: 0, total1h: 0, byType: [], byProtocol: [], topIps: [], latestEvents: [], isUnderAttack: false };
  if (!path.startsWith(`${API}/`)) return undefined;
  if (MODE === 'down') return error(503, 'REDIS_UNAVAILABLE', 'Redis nicht erreichbar');
  const sub = path.slice(API.length);
  if (sub === '/locks') {
    return { ips: state.locks.filter((l) => l.scope === 'ip'), accounts: state.locks.filter((l) => l.scope === 'account'), truncated: false, repeatWindowDays: 7 };
  }
  if (sub === '/locks/release') {
    if (body.id === '198.51.100.9') return error(503, 'REDIS_UNAVAILABLE', 'Redis nicht erreichbar');
    state.locks = state.locks.filter((l) => l.id !== body.id);
    const covered = body.id.startsWith('192.0.2.') && state.rules.some((r) => r.cidr === '192.0.2.0/24');
    return { released: true, scope: body.scope, id: body.id, stillBlockedBy: covered ? ['192.0.2.0/24'] : [] };
  }
  if (sub === '/rules' && method === 'POST') return addRule(body);
  if (sub === '/rules') {
    const own = state.rules.some((r) => r.kind === 'ALLOW' && r.cidr === '198.51.100.77/32');
    return {
      block: state.rules.filter((r) => r.kind === 'BLOCK'), allow: state.rules.filter((r) => r.kind === 'ALLOW'),
      callerIp: '198.51.100.77', callerVerdict: own ? 'allow' : 'none', callerPrivate: false,
      envExempt: MODE === 'empty' ? [] : ['10.20.0.0/16'], maxEntries: 1000, minPrefix: { 4: 8, 6: 16 },
    };
  }
  if (sub.startsWith('/rules/') && method === 'DELETE') {
    const id = decodeURIComponent(sub.slice('/rules/'.length));
    state.rules = state.rules.filter((r) => r.id !== id);
    return {};
  }
  if (sub === '/settings') {
    if (method === 'PUT') {
      if (body.notifyRecipient && !/^\S+@\S+\.\S+$/.test(body.notifyRecipient)) return error(400, 'VALIDATION', 'Ungültige Einstellungen');
      Object.assign(state.settings, body);
    }
    return settingsView();
  }
  return undefined;
}
