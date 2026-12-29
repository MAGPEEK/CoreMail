/**
 * In-memory Prisma stand-in for the S/MIME tables. Every call yields first, so parallel
 * calls interleave; `$queryRaw` (only used for the row lock on the owner) holds the row
 * until the transaction ends; a failed transaction restores the key rows.
 */
type Row = Record<string, unknown>;

const TABLES = ['domain', 'user', 'sharedMailbox', 'emailAlias', 'mailbox', 'smimeKey', 'smimeOrg', 'smimeContactCert'] as const;
type Table = (typeof TABLES)[number];

const DEFAULTS: Partial<Record<Table, Row>> = {
  user: { active: true }, sharedMailbox: { active: true }, emailAlias: { active: true },
  mailbox: { userId: null, sharedBoxId: null },
  smimeKey: { userId: null, sharedMailboxId: null, status: 'ACTIVE', revokedAt: null, revokeReason: null, exportedAt: null, inactive: [] },
};

export function createSmimeFake() {
  const db = Object.fromEntries(TABLES.map((t) => [t, [] as Row[]])) as Record<Table, Row[]>;
  let seq = 0;
  const locks = new Map<string, Promise<void>>();
  const by = (t: Table, column: string, value: unknown) => db[t].filter((r) => value && r[column] === value);
  const related = (r: Row, k: string): { table: Table; rows: Row[]; list: boolean } | null => {
    if (k === 'user') return { table: 'user', rows: by('user', 'id', r['userId']), list: false };
    if (k === 'shared') return { table: 'sharedMailbox', rows: by('sharedMailbox', 'id', r['sharedMailboxId']), list: false };
    if (k === 'aliases') return { table: 'emailAlias', rows: db.emailAlias.filter((a) => a['targetUserId'] === r['id'] || a['targetSharedId'] === r['id']), list: true };
    return null;
  };

  const plain = (c: unknown): c is Row => !!c && typeof c === 'object' && !Array.isArray(c) && !(c instanceof Date);
  function field(v: unknown, c: unknown): boolean {
    if (!plain(c)) return v === c;
    return Object.entries(c).every(([op, arg]) => {
      if (op === 'equals') return JSON.stringify(v) === JSON.stringify(arg);
      if (op === 'in') return (arg as unknown[]).includes(v);
      if (op === 'not') return v !== arg;
      if (op === 'lte') return (v as Date) <= (arg as Date);
      if (op === 'gte') return (v as Date) >= (arg as Date);
      if (op === 'has') return (v as unknown[]).includes(arg);
      if (op === 'is') return plain(v) && match(v, arg as Row);
      if (op === 'some') return ((v ?? []) as Row[]).some((r) => match(r, arg as Row));
      if (op === 'startsWith') return typeof v === 'string' && v.startsWith(arg as string);
      throw new Error(`smime-fake: operator ${op}`);
    });
  }
  function match(r: Row, where: Row = {}): boolean {
    return Object.entries(where).every(([k, c]) => {
      if (k === 'AND') return (c as Row[]).every((w) => match(r, w));
      if (k === 'OR') return (c as Row[]).some((w) => match(r, w));
      if (k === 'NOT') return !match(r, c as Row);
      if (k === 'userId_address') return match(r, c as Row);
      const rel = related(r, k);
      return rel ? rel.rows.some((x) => match(x, rel.list ? (c as { some: Row }).some : c as Row)) : field(r[k], c);
    });
  }
  function project(r: Row, select?: Row): Row {
    if (!select) return { ...r };
    return Object.fromEntries(Object.entries(select).map(([k, s]) => {
      const rel = related(r, k);
      if (!rel) return [k, r[k] ?? null];
      const rows = rel.rows.filter((x) => match(x, (s as { where?: Row }).where)).map((x) => project(x, (s as { select?: Row }).select));
      return [k, rel.list ? rows : rows[0] ?? null];
    }));
  }

  type Args = { where?: Row; select?: Row; data?: Row; orderBy?: Row; take?: number; create?: Row; update?: Row };
  const model = (t: Table) => {
    const op = <T>(fn: (a: Args) => T) => async (a: Args = {}): Promise<T> => {
      await new Promise((done) => setImmediate(done));
      return fn(a);
    };
    const insert = (data: Row): Row => {
      if (t === 'smimeKey' && db.smimeKey.some((r) => r['fingerprint'] === data['fingerprint'])) throw Object.assign(new Error('unique'), { code: 'P2002' });
      const row = { id: `${t}${++seq}`, createdAt: new Date(seq), ...DEFAULTS[t], ...data };
      db[t].push(row);
      return { ...row };
    };
    const first = (a: Args) => { const r = db[t].find((x) => match(x, a.where)); return r ? project(r, a.select) : null; };
    const update = (a: Args) => { const hit = db[t].filter((x) => match(x, a.where)); hit.forEach((r) => Object.assign(r, a.data)); return { count: hit.length }; };
    const remove = (a: Args) => { const hit = db[t].filter((x) => match(x, a.where)); db[t] = db[t].filter((x) => !hit.includes(x)); return { count: hit.length }; };
    return {
      findUnique: op(first), findFirst: op(first), findUniqueOrThrow: op((a) => first(a)!),
      findMany: op((a) => {
        const rows = db[t].filter((x) => match(x, a.where));
        const [column, dir] = Object.entries(a.orderBy ?? {})[0] ?? [];
        if (column) rows.sort((x, y) => ((x[column] as Date) < (y[column] as Date) ? -1 : 1) * (dir === 'desc' ? -1 : 1));
        return rows.slice(0, a.take).map((r) => project(r, a.select));
      }),
      create: op((a) => insert(a.data!)),
      updateMany: op(update), deleteMany: op(remove),
      delete: op((a) => { // onDelete: SetNull
        const id = a.where!['id'];
        remove(a);
        for (const r of db.smimeKey) for (const c of ['userId', 'sharedMailboxId']) if (r[c] === id) r[c] = null;
      }),
      upsert: op((a) => (update({ ...a, data: a.update! }).count ? first(a) : insert(a.create!))),
    };
  };

  const models = Object.fromEntries(TABLES.map((t) => [t, model(t)]));
  const $transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
    const releases: (() => void)[] = [];
    let before: Row[] | null = null;
    const $queryRaw = async (sql: TemplateStringsArray, id: string) => {
      while (locks.has(id)) await locks.get(id);
      if (sql[1]!.includes('FOR NO KEY UPDATE')) locks.set(id, new Promise((done) => releases.push(() => { locks.delete(id); done(); })));
      before = db.smimeKey.map((r) => ({ ...r }));
      return by(sql[0]!.includes('"users"') ? 'user' : 'sharedMailbox', 'id', id);
    };
    try {
      return await fn({ ...models, $queryRaw });
    } catch (err) {
      if (before) db.smimeKey = before;
      throw err;
    } finally {
      releases.forEach((r) => r());
    }
  };
  return { $on: () => undefined, $transaction, ...models };
}
