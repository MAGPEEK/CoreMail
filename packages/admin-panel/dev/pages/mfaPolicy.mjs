/** Mock answers of the MFA policy page (12.6.0); undefined = not handled here. `path` starts after /api/v1. */
const policy = { users: 'optional', admins: 'required', graceDays: 7, blocksPrimaryPassword: false, adminGraceDays: 14, rememberDays: 30, rememberDaysAdmins: 30 };
const accounts = [
  { id: 'm1', email: 'anna.berger@example.test', displayName: 'Anna Berger', role: 'ORGANIZATION_MANAGEMENT', mfaPolicy: null, enrolled: true, self: true },
  { id: 'm2', email: 'tom.keller@example.test', displayName: 'Tom Keller', role: 'HELP_DESK', mfaPolicy: null, enrolled: false, self: false },
  ...['Clara Vogt', 'Jonas Reiter', 'Mira Lang', 'Paul Seidel', 'Sofia Brandt'].map((displayName, i) => ({
    id: `m${i + 3}`, email: `${displayName.toLowerCase().replace(' ', '.')}@example.test`, displayName, role: 'USER', mfaPolicy: i === 1 ? 'required' : null, enrolled: i === 0, self: false,
  })),
];

const effective = (a) => (a.mfaPolicy ? { level: a.mfaPolicy, source: 'user' }
  : a.role !== 'USER' && policy.admins === 'required' ? { level: 'required', source: 'admin' } : { level: policy.users, source: 'global' });
const count = (list) => ({ total: list.length, enrolled: list.filter((a) => a.enrolled).length, requiredByException: list.filter((a) => a.mfaPolicy === 'required').length });
const policyView = () => {
  const admins = accounts.filter((a) => a.role !== 'USER');
  return { policy: { ...policy }, admins, counts: { admins: count(admins), users: count(accounts.filter((a) => a.role === 'USER')) } };
};
const row = (a) => ({ ...a, active: true, effective: effective(a) });

export function mfaPolicyMock(method, path, body, url = '') {
  if (path === '/admin/settings/mfa-policy') {
    if (method === 'PUT') Object.assign(policy, body);
    return policyView();
  }
  if (path === '/admin/user-mfa') {
    const query = new URLSearchParams(url.split('?')[1]);
    const q = (query.get('q') ?? '').toLowerCase();
    return { items: accounts.filter((a) => (query.has('overrides') ? a.mfaPolicy : `${a.displayName} ${a.email}`.toLowerCase().includes(q))).map(row), more: false };
  }
  const id = path.match(/^\/admin\/user-mfa\/([^/]+)$/)?.[1];
  if (!id) return undefined;
  const account = accounts.find((a) => a.id === id) ?? { ...accounts[2], id, mfaPolicy: null };
  if (method === 'PUT') account.mfaPolicy = body.mfaPolicy === 'inherit' ? null : body.mfaPolicy;
  return { ...row(account), inherited: effective({ ...account, mfaPolicy: null }), trustedDevices: [], canWeaken: true, canRevokeDevices: true };
}
