/** In-memory tables for the backup lifecycle tests (globalThis.__prisma seam); import before @coremail/storage. */
process.env['DATABASE_URL'] ??= 'postgresql://test:test@localhost:5432/coremail_test';
process.env['JWT_SECRET'] ??= 'x'.repeat(40);
process.env['PEPPER'] ??= 'y'.repeat(40);

export type Row = Record<string, unknown> & { id: string };
type Where = Record<string, unknown>;

const time = (v: unknown): unknown => (v instanceof Date ? v.getTime() : v);

function matches(row: Row, where: Where = {}): boolean {
  return Object.entries(where).every(([k, w]) => {
    if (k === 'OR') return (w as Where[]).some((o) => matches(row, o));
    const v = row[k] ?? null;
    if (w === null || typeof w !== 'object') return v === w;
    if ('path' in w) return (v as Where | null)?.[(w as { path: string[] }).path[0]!] === (w as unknown as { equals: unknown }).equals; // one-level JSON path
    return Object.entries(w).every(([op, x]) => {
      if (op === 'in') return (x as unknown[]).includes(v);
      if (op === 'not') return v !== x;
      if (op === 'notIn') return !(x as unknown[]).includes(v);
      if (op === 'has') return Array.isArray(v) && v.includes(x);
      if (op === 'contains') return typeof v === 'string' && v.includes(x as string);
      if (op === 'gte') return v !== null && (time(v) as number) >= (time(x) as number);
      if (op === 'lt') return v !== null && (time(v) as number) < (time(x) as number);
      throw new Error(`fake-db: operator ${op}`);
    });
  });
}

interface Args { where?: Where; orderBy?: Where | Where[]; take?: number; skip?: number; cursor?: { id: string }; data?: Where }

interface Table { rows: Row[]; add: (r: Row) => void; api: Record<string, (a: Args) => Promise<unknown>> }

function table(rows: Row[], defaults: () => Omit<Row, 'id'> = () => ({})): Table {
  const findMany = async (a: Args = {}): Promise<Row[]> => {
    let out = rows.filter((r) => matches(r, a.where));
    const order = [a.orderBy ?? []].flat().flatMap((o) => Object.entries(o));
    out.sort((x, y) => {
      for (const [k, dir] of order) {
        const [p, q] = [time(x[k]) as number, time(y[k]) as number];
        if (p !== q) return (p < q ? -1 : 1) * (dir === 'desc' ? -1 : 1);
      }
      return 0;
    });
    if (a.cursor) out = out.slice(out.findIndex((r) => r.id === a.cursor!.id));
    return out.slice(a.skip ?? 0, a.take === undefined ? undefined : (a.skip ?? 0) + a.take).map((r) => ({ ...r }));
  };
  const updateMany = async (a: Args) => {
    const hit = rows.filter((r) => matches(r, a.where));
    for (const r of hit) Object.assign(r, a.data);
    return { count: hit.length };
  };
  const aggregate = async (a: Args & { _sum?: Where }) => {
    const hit = rows.filter((r) => matches(r, a.where));
    return { _count: hit.length, _sum: Object.fromEntries(Object.keys(a._sum ?? {}).map((k) => [k, hit.reduce((n, r) => n + BigInt((r[k] as bigint | null) ?? 0), 0n)])) };
  };
  return {
    rows,
    add: (r: Row) => { rows.push({ ...defaults(), ...r }); },
    api: {
      findMany, updateMany, aggregate,
      findFirst: async (a: Args) => (await findMany(a))[0] ?? null,
      findUnique: async (a: Args) => (await findMany(a))[0] ?? null,
      upsert: async (a: Args & { create?: Where; update?: Where }) => {
        if (!(await updateMany({ ...a, data: a.update ?? {} })).count) rows.push({ id: '', ...defaults(), ...a.create });
        return {};
      },
      update: async (a: Args) => { if (!(await updateMany(a)).count) throw new Error('not found'); return {}; },
      delete: async (a: Args) => { const i = rows.findIndex((r) => matches(r, a.where)); if (i < 0) throw new Error('not found'); return rows.splice(i, 1)[0]!; },
      create: async (a: Args) => {
        const row = { id: `row${rows.length}`, createdAt: new Date(), ...defaults(), ...a.data };
        rows.push(row);
        return { ...row };
      },
      deleteMany: async (a: Args) => {
        const gone = rows.filter((r) => matches(r, a.where));
        for (const r of gone) rows.splice(rows.indexOf(r), 1);
        return { count: gone.length };
      },
    },
  };
}

export const jobs = table([], () => ({
  userId: null, scope: 'user', status: 'COMPLETED', scheduleId: null, downloadUrl: null, sizeBytes: null, logicalBytes: null, format: 'zip', errorClass: null, errorMsg: null,
  progressMeta: null, parentJobId: null, pinnedAt: null, pinnedBy: null, pinNote: null, keepReasons: [], expiresAt: null,
  completedAt: null, durationMs: null, progress: 100, messageCount: null, triggeredBy: 'CRON',
}));
export const schedules = table([], () => ({ enabled: true, scope: 'full', format: 'zip', secondCopy: false, cron: '0 2 * * *', retentionDays: 30 }));
export const settings = table([]);
export const mailboxes = table([]);
export const users = table([]);
export const audits = table([]);
export const storeRuns = table([], () => ({
  startedAt: new Date(), finishedAt: null, dryRun: false, objectsTotal: null, bytesTotal: null, objectsDeleted: null, bytesDeleted: null, objectsMissing: null, objectsDamaged: null,
  progress: null, errorMsg: null,
}));

export function resetDb(): void {
  for (const t of [jobs, schedules, settings, mailboxes, users, audits, storeRuns]) t.rows.length = 0;
}

(globalThis as Record<string, unknown>)['__prisma'] = {
  $on: () => undefined,
  backupJob: jobs.api, backupSchedule: schedules.api, backupSettings: settings.api, mailbox: mailboxes.api, user: users.api, auditLog: audits.api, backupStoreRun: storeRuns.api,
};

/**
 * In-memory Redis with what the locks, the store leases (store/lease.ts, told apart by the commands in
 * their scripts) and the "enforced since" keys use. `users` = shared leases (token → expiry), `keys` = the rest.
 */
export function fakeRedis() {
  const m = new Map<string, string>();
  const users = new Map<string, number>();
  const alive = (token: string): boolean => (users.get(token) ?? 0) > Date.now();
  return {
    keys: m,
    users,
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string, ...opts: Array<string | number | undefined>) => {
      if (opts.includes('NX') && m.has(k)) return null;
      m.set(k, v);
      return 'OK' as const;
    },
    eval: async (script: string, n: number, k: string, ...rest: string[]) => {
      const [token, ttl] = rest.slice(n - 1) as [string, string];
      if (script === "return redis.call('exists', KEYS[1])") return m.has(k) ? 1 : 0;
      if (script.includes("'zcard'")) {
        if (m.has(k) || [...users.keys()].some(alive)) return 0;
        m.set(k, token);
        return 1;
      }
      if (script.includes("'zrem'")) return users.delete(token) ? 1 : 0;
      if (script.includes("'zadd'")) {
        if (script.includes("'zscore'") ? !alive(token) : m.has(k)) return 0;
        users.set(token, Date.now() + Number(ttl));
        return 1;
      }
      if (script.includes("'NX'")) { if (m.has(k)) return 0; m.set(k, token); return 1; }
      if (m.get(k) !== token) return 0;
      if (script.includes('"del"')) m.delete(k);
      return 1;
    },
  };
}

export const day = (n: number, hour = 0): Date => new Date(Date.UTC(2026, 0, 1 + n, hour));

/** A full backup run: master job + one archive per mailbox owner. */
export function addFullRun(id: string, at: Date, owners: readonly string[], over: Partial<Row> = {}): void {
  jobs.add({ id, scope: 'full', scheduleId: 's', createdAt: at, progressMeta: { total: owners.length, failed: 0 }, ...over });
  for (const o of owners) {
    jobs.add({
      id: `${id}-${o}`, userId: o, scheduleId: 's', createdAt: new Date(at.getTime() + 60_000), parentJobId: id,
      downloadUrl: `full-backup/${at.toISOString().slice(0, 10)}/${id}/${o}_at_ex.test.zip.enc`, sizeBytes: 100n,
    });
  }
}
