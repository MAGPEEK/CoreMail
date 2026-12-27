#!/usr/bin/env node
// CoreMail — classifies the warnings of a refused `prisma db push` for
// schema-sync.sh (installed as /usr/local/lib/coremail/schema-sync-classify.mjs).
//
//   node schema-sync-classify.mjs [<db schema>] < prisma-output.txt
//
// Prisma reports "There might be data loss" for changes that never delete
// anything. The one CoreMail relies on is a NEW UNIQUE CONSTRAINT (Prisma 5):
//   • A unique constraint covering the columns `[calendarId,uid]` on the table
//     `resource_bookings` will be added. If there are existing duplicate values, this will fail.
// It is safe as long as the table holds no duplicates. For every such
// constraint schema-sync runs the guard query printed below and, when the guard
// answers "check", the duplicate-check query, before it applies the change
// automatically.
//
// RETIRED TABLES (10.0.0): the tables of a feature CoreMail removed on purpose
// (RETIRED_TABLES below — the room/equipment mailboxes, the log forwarding
// settings of 11.0.0) are dropped as well:
//   • You are about to drop the `resource_bookings` table, which is not empty (3 rows).
// schema-sync writes its pre-migration dump FIRST (mandatory, like
// COREMAIL_ALLOW_SCHEMA_DATA_LOSS) and logs every retired table; only a table
// on that list qualifies, and only when every other warning is a safe unique
// constraint (and the database schema name is a plain identifier). Data of a
// retired table that lives in kept tables (RETIREMENT_CLEANUP: the room
// mailboxes' own mailbox rows) is deleted after the dump, before the drop.
//
// EVERY other warning — dropped table ("You are about to drop the `x` table,
// which is not empty (N rows)."), dropped column ("You are about to drop the
// column `c` on the `t` table, which still contains N non-null values."), type
// change, removed enum value, primary key change, anything unknown — is "unsafe"
// and stays fail-closed (COREMAIL_ALLOW_SCHEMA_DATA_LOSS).
//
// The constraint may cover a column the same update creates (9.4 → 9.5:
// Task.uid String? with @@unique([userId, uid])). The duplicate check cannot
// read a column that does not exist yet, so the guard looks first:
//   new-table   the table does not exist yet — no rows, nothing to check
//   new-column  an optional constraint column WITHOUT a default does not exist
//               yet — Prisma adds it as NULL in every row, and NULLs never
//               conflict in a PostgreSQL unique constraint
//   check       run the duplicate check (it fails — fail-closed — when it names
//               a column that does not exist yet, e.g. one with a default)
// Which columns are optional without a default comes from the target Prisma
// schema: COREMAIL_PRISMA_SCHEMA_FILE, default prisma/schema.prisma below the
// working directory (schema-sync.sh runs in the storage package). Without a
// readable schema no column counts as optional (fail-closed).
//
// Output (tab-separated lines, read by schema-sync.sh):
//   verdict<TAB>safe|retire|unsafe|none
//   unique<TAB><table><TAB><col,col><TAB><guard SQL><TAB><SQL returning the number of duplicate groups>
//   retired<TAB><table><TAB><rows><TAB><why the table is retired>
//   cleanup<TAB><table><TAB><what><TAB><SQL deleting it, answering a one-line count summary>
//   unsafe<TAB><warning text>
// "safe" = only new unique constraints; "retire" = retired tables (and maybe new
// unique constraints); "none" = no warning bullet recognised (schema-sync treats
// it as unsafe).
//
// OPTIONAL EXTENSIONS (10.2): a new extension + index (pg_trgm and the trigram GIN
// index of the mail search) produce NO data-loss warning — `prisma db push` applies
// them on its own (Prisma never drops extensions the schema does not list). It can
// fail when the database cannot provide the extension (the least-privilege app role
// has no CREATE on the database, the server lacks the contrib module, the extension
// lives in a schema outside the search path). Then:
//   node schema-sync-classify.mjs --optional-failure < prisma-output.txt
//     → "<extension><TAB><what needs it>" (nothing when no optional extension failed)
//   node schema-sync-classify.mjs --strip-optional <extension> <schema file>
//     → the schema without the lines tagged `// schema-sync:optional <extension>`
// and schema-sync pushes that copy (the search works without its index; the next
// start tries the full schema again). Only the `extensions = [<extension>]` line and
// `@@index(…)` lines may carry the tag — anything else is refused (fail-closed).
// No dependencies; Node 18+. Tests: node --test infra/docker/schema-sync-classify.test.mjs
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNIQUE_RE = /^A unique constraint covering the columns `\[([^\]]+)\]` on the table `([^`]+)` will be added\. If there are existing duplicate values, this will fail\.$/;
const DROP_TABLE_RE = /^You are about to drop the `([^`]+)` table, which is not empty \((\d+) rows?\)\.$/;

/**
 * Tables of features CoreMail removed on purpose: schema-sync drops them after its
 * pre-migration dump without COREMAIL_ALLOW_SCHEMA_DATA_LOSS. Only ever add a table
 * whose model is gone from schema.prisma for good.
 */
export const RETIRED_TABLES = Object.freeze({
  resource_mailboxes: 'room/equipment mailboxes, removed in CoreMail 10.0.0',
  resource_calendars: 'room/equipment booking calendars, removed in CoreMail 10.0.0',
  resource_bookings: 'room/equipment bookings, removed in CoreMail 10.0.0',
  log_forwarding_settings: 'log forwarding settings, removed in CoreMail 11.0.0',
});

const q = (id) => `"${id}"`;
const lit = (id) => `'${id}'`;

/**
 * SQL: deletes the mailbox rows of the room/equipment mailboxes (resource_mailboxes.mailboxId)
 * — their folders, messages, attachments, delegates and folder permissions follow through
 * the ON DELETE CASCADE foreign keys. Only owner-less rows (no user, no shared mailbox) are
 * touched. One statement = one transaction; it answers "<n> mailbox(es), <n> folder(s),
 * <n> message(s)" (counted on the statement's snapshot, i.e. before the delete). Run again
 * it deletes nothing (idempotent). The raw-message / attachment objects stay in the object
 * store, unreferenced (no row points at them, so no API can serve them).
 */
export function roomMailboxCleanupSql(schema) {
  const t = (table) => `${q(schema)}.${q(table)}`;
  const doomed = `SELECT m."id" FROM ${t('mailboxes')} m JOIN ${t('resource_mailboxes')} r ON r."mailboxId" = m."id" WHERE m."userId" IS NULL AND m."sharedBoxId" IS NULL`;
  const folders = `SELECT f."id" FROM ${t('folders')} f WHERE f."mailboxId" IN (SELECT "id" FROM doomed)`;
  return `WITH doomed AS (${doomed}), gone AS (DELETE FROM ${t('mailboxes')} WHERE "id" IN (SELECT "id" FROM doomed) RETURNING "id") `
    + `SELECT (SELECT count(*) FROM gone) || ' mailbox(es), ' || (SELECT count(*) FROM (${folders}) AS fo) || ' folder(s), ' `
    + `|| (SELECT count(*) FROM ${t('messages')} WHERE "folderId" IN (${folders})) || ' message(s)'`;
}

/**
 * Data of a retired table that lives in tables CoreMail keeps — removed after the
 * pre-migration dump and BEFORE the push drops the table (schema-sync.sh). 10.0.0: the
 * room/equipment mailboxes' own mailbox rows, which would otherwise stay without owner.
 */
export const RETIREMENT_CLEANUP = Object.freeze({
  resource_mailboxes: Object.freeze({ what: 'mailboxes of the former room/equipment mailboxes', sql: roomMailboxCleanupSql }),
});

/** Splits Prisma's output into warning bullets ("•" lines plus their continuation lines). */
export function parseWarnings(text) {
  const out = [];
  let cur = null;
  for (const raw of String(text).replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const m = /^•\s*(.*)$/.exec(line);
    if (m) {
      if (cur !== null) out.push(cur);
      cur = m[1].trim();
    } else if (cur !== null && line) {
      cur += ` ${line}`;
    } else if (cur !== null) {
      out.push(cur);
      cur = null;
    }
  }
  if (cur !== null) out.push(cur);
  return out;
}

/** A schema line without its `//` comment (string literals are kept). */
function stripComment(line) {
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && inString) i++;
    else if (ch === '"') inString = !inString;
    else if (!inString && ch === '/' && line[i + 1] === '/') return line.slice(0, i);
  }
  return line;
}

/**
 * Columns per table that the Prisma schema declares optional WITHOUT a default
 * (`name Type?`, no @default): Map<table, Set<column>>. Table = @@map or the
 * model name, column = @map or the field name.
 */
export function optionalColumnsWithoutDefault(schemaText) {
  const tables = new Map();
  const modelRe = /^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)^\s*\}/gm;
  for (const [, model, body] of String(schemaText).replace(/\r/g, '').matchAll(modelRe)) {
    let table = model;
    const columns = new Set();
    for (const raw of body.split('\n')) {
      const line = stripComment(raw).trim();
      const map = /^@@map\(\s*"([^"]+)"\s*\)/.exec(line);
      if (map) { table = map[1]; continue; }
      const field = /^([A-Za-z_][A-Za-z0-9_]*)\s+[A-Za-z_][A-Za-z0-9_]*(\?|\[\])?(.*)$/.exec(line);
      if (!field || field[2] !== '?' || /@default\(|@relation\(/.test(field[3])) continue;
      columns.add(/@map\(\s*"([^"]+)"\s*\)/.exec(field[3])?.[1] ?? field[1]);
    }
    tables.set(table, columns);
  }
  return tables;
}

/** SQL: number of value groups that would violate UNIQUE(columns) (NULLs never conflict in PostgreSQL). */
export function duplicateCheckSql(schema, table, columns) {
  const cols = columns.map(q).join(', ');
  const notNull = columns.map((c) => `${q(c)} IS NOT NULL`).join(' AND ');
  return `SELECT count(*) FROM (SELECT 1 FROM ${q(schema)}.${q(table)} WHERE ${notNull} GROUP BY ${cols} HAVING count(*) > 1) AS d`;
}

/**
 * SQL answering new-table | new-column | check (see the header). `optional` =
 * the constraint columns the target schema declares optional without a default.
 */
export function guardSql(schema, table, optional) {
  const newColumn = optional.length === 0 ? '' : ` WHEN (SELECT count(*) FROM information_schema.columns WHERE table_schema = ${lit(schema)} AND table_name = ${lit(table)} AND column_name IN (${optional.map(lit).join(', ')})) < ${optional.length} THEN 'new-column'`;
  return `SELECT CASE WHEN to_regclass(${lit(`${q(schema)}.${q(table)}`)}) IS NULL THEN 'new-table'${newColumn} ELSE 'check' END`;
}

/**
 * Classifies one warning: { kind: 'unique', table, columns, guard, sql },
 * { kind: 'retired', table, rows, reason } or { kind: 'unsafe', text }.
 * `optionalColumns` = optionalColumnsWithoutDefault() of the target schema.
 */
export function classifyWarning(text, schema = 'public', optionalColumns = new Map()) {
  const drop = DROP_TABLE_RE.exec(text.trim());
  // The clean-up SQL quotes the schema name — an unusual one is not auto-applied.
  if (drop && Object.hasOwn(RETIRED_TABLES, drop[1]) && IDENT.test(schema)) {
    const table = drop[1];
    const cleanup = Object.hasOwn(RETIREMENT_CLEANUP, table) ? RETIREMENT_CLEANUP[table] : null;
    return {
      kind: 'retired', table, rows: Number(drop[2]), reason: RETIRED_TABLES[table],
      ...(cleanup ? { cleanup: { what: cleanup.what, sql: cleanup.sql(schema) } } : {}),
    };
  }
  const m = UNIQUE_RE.exec(text.trim());
  if (m) {
    const table = m[2];
    const columns = m[1].split(',').map((c) => c.trim());
    // Identifiers are quoted into SQL — anything unusual is not auto-applied.
    if (IDENT.test(schema) && IDENT.test(table) && columns.length > 0 && columns.every((c) => IDENT.test(c))) {
      const optional = columns.filter((c) => optionalColumns.get(table)?.has(c));
      return { kind: 'unique', table, columns, guard: guardSql(schema, table, optional), sql: duplicateCheckSql(schema, table, columns) };
    }
  }
  return { kind: 'unsafe', text: text.trim() };
}

/**
 * Classifies a whole Prisma output. verdict: safe (only new unique constraints) |
 * retire (retired tables, otherwise only new unique constraints) | unsafe | none.
 */
export function classify(output, schema = 'public', optionalColumns = new Map()) {
  const items = parseWarnings(output).map((w) => classifyWarning(w, schema, optionalColumns));
  // "We found changes that cannot be executed" — never auto-applied.
  const unexecutable = /cannot be executed/i.test(String(output));
  let verdict = 'none';
  if (items.length > 0) {
    const automatic = !unexecutable && items.every((i) => i.kind === 'unique' || i.kind === 'retired');
    verdict = !automatic ? 'unsafe' : items.some((i) => i.kind === 'retired') ? 'retire' : 'safe';
  } else if (unexecutable) verdict = 'unsafe';
  return { verdict, items };
}

/** Pure: one output line per classified warning (tabs / newlines of free text flattened). */
function formatItem(i) {
  const flat = (s) => String(s).replace(/[\t\n]/g, ' ');
  if (i.kind === 'unique') return `unique\t${i.table}\t${i.columns.join(',')}\t${i.guard}\t${i.sql}`;
  if (i.kind === 'retired') {
    const line = `retired\t${i.table}\t${i.rows}\t${flat(i.reason)}`;
    return i.cleanup ? `${line}\ncleanup\t${i.table}\t${flat(i.cleanup.what)}\t${flat(i.cleanup.sql)}` : line;
  }
  return `unsafe\t${flat(i.text)}`;
}

/** Database schema from a Prisma DATABASE_URL (?schema=…), default public. */
export function schemaFromUrl(url) {
  const m = /[?&]schema=([^&]+)/.exec(String(url ?? ''));
  return m ? decodeURIComponent(m[1]) : 'public';
}

/** Optional columns of the target Prisma schema file; empty (fail-closed) when it cannot be read. */
export function loadOptionalColumns(file) {
  try {
    return optionalColumnsWithoutDefault(readFileSync(file, 'utf8'));
  } catch {
    return new Map();
  }
}

export function format(result) {
  return `${[`verdict\t${result.verdict}`, ...result.items.map(formatItem)].join('\n')}\n`;
}

// ── Optional extensions (10.2) ───────────────────────────────────────────────

/**
 * Extensions the schema can do without, with the Prisma / PostgreSQL errors that
 * mean "this database cannot provide it". Only ever list an extension whose
 * tagged lines are indexes (performance only, no data).
 */
export const OPTIONAL_EXTENSIONS = Object.freeze({
  pg_trgm: Object.freeze({
    what: 'the trigram index of the mail search (messages_search_trgm_idx)',
    errors: Object.freeze([
      /permission denied to create extension "pg_trgm"/i,
      /extension "pg_trgm" is not available/i,
      /could not open extension control file "[^"]*pg_trgm\.control"/i,
      /operator class "gin_trgm_ops" does not exist/i,
    ]),
  }),
});

const OPTIONAL_TAG = /\/\/\s*schema-sync:optional\s+([A-Za-z0-9_]+)\s*$/;

/** The optional extension a failed push could not get: { name, what } or null. */
export function optionalExtensionFailure(output) {
  const text = String(output);
  for (const [name, ext] of Object.entries(OPTIONAL_EXTENSIONS)) {
    if (ext.errors.some((re) => re.test(text))) return { name, what: ext.what };
  }
  return null;
}

/**
 * The schema without the lines tagged `// schema-sync:optional <name>`. Throws
 * (fail-closed) for an unknown extension, when nothing is tagged, or when a
 * tagged line is anything but `extensions = [<name>]` or an `@@index(…)`.
 */
export function stripOptional(schemaText, name) {
  if (!Object.hasOwn(OPTIONAL_EXTENSIONS, name)) throw new Error(`${name} is not an optional extension`);
  const lines = String(schemaText).split('\n');
  const kept = [];
  let removed = 0;
  for (const line of lines) {
    const tag = OPTIONAL_TAG.exec(line.replace(/\r$/, ''));
    if (!tag || tag[1] !== name) { kept.push(line); continue; }
    const code = stripComment(line).trim();
    const extensionsLine = new RegExp(`^extensions\\s*=\\s*\\[\\s*${name}\\s*\\]$`).test(code);
    if (!extensionsLine && !/^@@index\(/.test(code)) {
      throw new Error(`only "extensions = [${name}]" and @@index lines may be tagged optional, not: ${code}`);
    }
    removed++;
  }
  if (removed === 0) throw new Error(`no line is tagged "schema-sync:optional ${name}"`);
  return { text: kept.join('\n'), removed };
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (mode === '--optional-failure') {
    const hit = optionalExtensionFailure(await readStdin());
    if (hit) process.stdout.write(`${hit.name}\t${hit.what}\n`);
  } else if (mode === '--strip-optional') {
    try {
      process.stdout.write(stripOptional(readFileSync(process.argv[4] ?? '', 'utf8'), process.argv[3] ?? '').text);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }
  } else {
    const schema = mode || schemaFromUrl(process.env.DATABASE_URL);
    const optional = loadOptionalColumns(process.env.COREMAIL_PRISMA_SCHEMA_FILE || 'prisma/schema.prisma');
    process.stdout.write(format(classify(await readStdin(), schema, optional)));
  }
}
