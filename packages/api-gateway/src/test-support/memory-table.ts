/**
 * Test-only in-memory Prisma model (10.19 task lists / reminder worker tests) for the
 * `installFakePrisma` seam: where filters with equality (null-safe), Dates, `in`, `not`,
 * `lt`/`lte`/`gte`, `OR` and nested relation objects; unique columns throw P2002 like
 * PostgreSQL; `updatedAt` moves on every write unless the data sets it.
 */
type Row = Record<string, unknown>;

const OPS = ['in', 'not', 'lt', 'lte', 'gt', 'gte', 'has', 'contains'];
const num = (v: unknown): number | null => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : null);

function field(v: unknown, c: unknown): boolean {
  if (c instanceof Date) return num(v) === c.getTime();
  if (c !== null && typeof c === 'object' && !Array.isArray(c)) {
    const o = c as Row;
    if (!Object.keys(o).some((k) => OPS.includes(k))) return v !== null && typeof v === 'object' && matches(v as Row, o);
    if ('in' in o && !(o['in'] as unknown[]).includes(v ?? null)) return false;
    if ('not' in o && (v ?? null) === o['not']) return false;
    if ('has' in o && !(Array.isArray(v) && v.includes(o['has']))) return false;
    // `mode: 'insensitive'` is the only mode the routes use
    if ('contains' in o && !(typeof v === 'string' && v.toLowerCase().includes(String(o['contains']).toLowerCase()))) return false;
    const n = num(v);
    if ('lt' in o && !(n !== null && n < num(o['lt'])!)) return false;
    if ('lte' in o && !(n !== null && n <= num(o['lte'])!)) return false;
    if ('gt' in o && !(n !== null && n > num(o['gt'])!)) return false;
    if ('gte' in o && !(n !== null && n >= num(o['gte'])!)) return false;
    return true;
  }
  return (v ?? null) === c;
}

export function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, c]) => (k === 'OR' ? (c as Row[]).some((w) => matches(row, w)) : field(row[k], c)));
}

let seq = 0;
let clock = Date.parse('2026-12-01T00:00:00Z');

export function memoryTable(prefix: string, defaults: () => Row = () => ({}), unique: string[] = []) {
  const rows: Row[] = [];
  const copy = (r: Row): Row => ({ ...r });
  const stamp = (data: Row): Row => ('updatedAt' in data ? data : { ...data, updatedAt: new Date(++clock) });
  return {
    rows,
    findUnique: (a: { where: Row }) => { const r = rows.find((x) => matches(x, a.where)); return r ? copy(r) : null; },
    findFirst: (a: { where: Row }) => { const r = rows.find((x) => matches(x, a.where)); return r ? copy(r) : null; },
    findMany: (a: { where?: Row; orderBy?: Row | Row[]; take?: number } = {}) => {
      const out = rows.filter((x) => matches(x, a.where)).map(copy);
      const orders = Array.isArray(a.orderBy) ? a.orderBy : a.orderBy ? [a.orderBy] : [];
      for (const o of [...orders].reverse()) {
        const [k, dir] = Object.entries(o)[0] as [string, unknown];
        const sign = dir === 'desc' ? -1 : 1;
        out.sort((x, y) => (typeof x[k] === 'string' && typeof y[k] === 'string'
          ? (x[k] as string).localeCompare(y[k] as string)
          : (num(x[k]) ?? Infinity) - (num(y[k]) ?? Infinity)) * sign);
      }
      return a.take !== undefined ? out.slice(0, a.take) : out;
    },
    count: (a: { where?: Row } = {}) => rows.filter((x) => matches(x, a.where)).length,
    aggregate: (a: { where?: Row }) => {
      const vals = rows.filter((x) => matches(x, a.where)).map((x) => x['sortOrder'] as number);
      return { _max: { sortOrder: vals.length ? Math.max(...vals) : null } };
    },
    groupBy: (a: { by: string[]; where?: Row }) => {
      const key = a.by[0]!;
      const counts = new Map<unknown, number>();
      for (const x of rows.filter((r) => matches(r, a.where))) counts.set(x[key] ?? null, (counts.get(x[key] ?? null) ?? 0) + 1);
      return [...counts].map(([k, n]) => ({ [key]: k, _count: { _all: n } }));
    },
    create: (a: { data: Row }) => {
      const row: Row = { id: `${prefix}${++seq}`, ...defaults(), createdAt: new Date(++clock), ...stamp(a.data) };
      for (const k of unique) {
        if (row[k] != null && rows.some((x) => x[k] === row[k])) throw Object.assign(new Error(`unique ${k}`), { code: 'P2002' });
      }
      rows.push(row);
      return copy(row);
    },
    createMany: (a: { data: Row[] }) => { for (const d of a.data) rows.push({ ...d }); return { count: a.data.length }; },
    update: (a: { where: Row; data: Row }) => {
      const row = rows.find((x) => matches(x, a.where));
      if (!row) throw Object.assign(new Error(`${prefix} not found`), { code: 'P2025' });
      Object.assign(row, stamp(a.data));
      return copy(row);
    },
    updateMany: (a: { where: Row; data: Row }) => {
      const hit = rows.filter((x) => matches(x, a.where));
      for (const row of hit) Object.assign(row, stamp(a.data));
      return { count: hit.length };
    },
    delete: (a: { where: Row }) => rows.splice(rows.findIndex((x) => matches(x, a.where)), 1)[0],
    deleteMany: (a: { where?: Row } = {}) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i]!, a.where)) rows.splice(i, 1);
      return { count: before - rows.length };
    },
  };
}

/** Column defaults of a Task row (schema.prisma) for {@link memoryTable}. */
export const TASK_DEFAULTS = (): Row => ({
  body: '', bodyHtml: '', status: 'NOT_STARTED', priority: 'NORMAL', percentComplete: 0, completedAt: null, dueDate: null,
  startDate: null, reminder: null, reminderByMail: false, reminderFiredAt: null, isPrivate: false, rrule: null,
  totalWorkMinutes: null, actualWorkMinutes: null, mileage: '', billingInfo: '', companies: '', uid: null, icalData: null,
  listId: null, parentId: null, sortOrder: 0, categories: [], myDayDate: null,
});

/** Column defaults of a Note row (10.20). */
export const NOTE_DEFAULTS = (): Row => ({
  subject: 'Notiz', body: '', color: 'YELLOW', categories: [], changeKey: '', notebookId: null, bodyHtml: null,
  pinnedAt: null, deletedAt: null, sortOrder: 0, snippet: null, checklistDone: null, checklistTotal: null, hasImage: null,
});

/** Column defaults of a Notebook row (10.20). */
export const NOTEBOOK_DEFAULTS = (): Row => ({ color: null, parentId: null, sortOrder: 0, isDefault: false, defaultFor: null });

/** Column defaults of a TaskList row. */
export const TASK_LIST_DEFAULTS = (): Row => ({ color: '#0078D4', icon: null, sortOrder: 0, isDefault: false, defaultFor: null });
