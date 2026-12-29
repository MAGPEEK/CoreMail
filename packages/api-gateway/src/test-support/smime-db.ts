/**
 * Test-only setup of the S/MIME tests: the in-memory tables of storage plus the ones the
 * admin guards read, and a Redis stand-in. With SMIME_TEST_DATABASE_URL the same tests run
 * on that PostgreSQL database (schema pushed, contents disposable). Import first.
 */
import { createFakePrisma, createFakeRedis } from '@coremail/storage/auth/testing';
import { createSmimeFake } from '@coremail/storage/smime/testing/smime-fake';
import type { SmimeRedis } from '../lib/smime-jobs.js';

type Row = Record<string, unknown>;
type Model = Record<string, (args?: Row) => Promise<unknown>>;

export const real = process.env['SMIME_TEST_DATABASE_URL'];
process.env['DATABASE_URL'] = real ?? 'postgresql://test:test@localhost:5432/test';
process.env['JWT_SECRET'] = 'test-secret-test-secret-test-secret-1234';
process.env['PEPPER'] = 'test-pepper-test-pepper-test-pepper-1234';
process.env['LOG_LEVEL'] = 'error';
delete process.env['MFA_ENCRYPTION_KEY'];

/** Locks and sets of smime-jobs.ts. */
export class MemoryRedis implements SmimeRedis {
  readonly keys = new Map<string, string | Set<string>>();
  private readonly members = (key: string) => (this.keys.get(key) as Set<string> | undefined) ?? new Set<string>();
  async set(key: string, value: string) { if (this.keys.has(key)) return null; this.keys.set(key, value); return 'OK'; }
  async eval(script: string, _n: number, ...[key, token]: (string | number)[]) {
    if (this.keys.get(String(key)) !== token) return 0;
    if (script.includes('"del"')) this.keys.delete(String(key));
    return 1;
  }
  async exists(...keys: string[]) { return keys.filter((k) => this.keys.has(k)).length; }
  async sadd(key: string, ...add: string[]) { this.keys.set(key, new Set([...this.members(key), ...add])); return add.length; }
  async srem(key: string, ...gone: string[]) {
    const left = [...this.members(key)].filter((m) => !gone.includes(m));
    if (left.length) this.keys.set(key, new Set(left)); else this.keys.delete(key);
    return gone.length;
  }
  async smembers(key: string) { return [...this.members(key)]; }
}

const g = globalThis as Record<string, unknown>;
export const redis = new MemoryRedis();
g['__smimeRedis'] = redis;
g['__authRedis'] = Object.assign(createFakeRedis(), { publish: async () => 1 });
g['__realtimeRedis'] = null;

if (!real) {
  const guards = createFakePrisma() as unknown as Record<string, Model>;
  const smime = createSmimeFake() as unknown as Record<string, Model>;
  for (const model of Object.values(smime)) {
    if (typeof model !== 'object') continue;
    model['count'] = async (a = {}) => (await model['findMany']!(a) as unknown[]).length;
    model['update'] = async (a = {}) => { await model['updateMany']!(a); return model['findFirst']!(a); };
  }
  // the columns' defaults
  const org = smime['smimeOrg']!;
  const upsert = org['upsert']!;
  org['upsert'] = (a = {}) => upsert({ ...a, create: {
    autoIssue: true, signDefault: 'internal', caCertPem: null, caPreviousPem: [], caKeyEnc: null, caName: null, caDomains: [],
    caNotAfter: null, crlNumber: 0, crlDer: null, crlThisUpdate: null, ...a['create'] as Row,
  } });
  // the guards read the domain through its relation
  const tables = { ...guards, ...smime };
  const adminScope: Model = { ...tables['adminScope'], findMany: async (args) => Promise.all((await tables['adminScope']!['findMany']!(args) as Row[])
    .map(async (r) => ({ ...r, domain: await tables['domain']!['findUnique']!({ where: { id: r['domainId'] } }) }))) };
  const none = { findMany: async () => [], findFirst: async () => null };
  g['__prisma'] = { taskListShare: none, notebookShare: none, sharedMailboxPerm: none, ...tables, adminScope };
}

export const { prisma } = await import('@coremail/storage');
export const RUN = Date.now().toString(36); // rows of an earlier run on a real database do not disturb

let n = 0;
export async function addDomain(name = `d${++n}-${RUN}.example`): Promise<{ id: string; name: string }> {
  return prisma.domain.create({ data: { name, dkimPrivateKey: '' } });
}
export async function addUser(domain: { id: string; name: string }, name: string, data: Row = {}): Promise<{ id: string; email: string; role: string }> {
  const user = await prisma.user.create({ data: { email: `${name}@${domain.name}`, displayName: name, domainId: domain.id, role: 'USER', passwordHash: 'x', ...data } as never });
  return user;
}
export async function addShared(domain: { id: string; name: string }, name: string): Promise<{ id: string; email: string }> {
  return prisma.sharedMailbox.create({ data: { email: `${name}@${domain.name}`, displayName: name, domainId: domain.id } });
}
export async function addAlias(domain: { id: string }, address: string, target: { targetUserId: string } | { targetSharedId: string }): Promise<{ id: string }> {
  return prisma.emailAlias.create({ data: { address, localPart: address.split('@')[0]!, domainId: domain.id, ...target } });
}
/** Empties what a test counts or lists. */
export async function reset(): Promise<void> {
  redis.keys.clear();
  await prisma.smimeKey.deleteMany({});
  await prisma.smimeOrg.deleteMany({});
  await prisma.auditLog.deleteMany({});
  await prisma.adminScope.deleteMany({});
  await prisma.emailAlias.deleteMany({});
  await prisma.sharedMailbox.deleteMany({});
  await prisma.user.deleteMany({});
  await prisma.domain.deleteMany({});
}
