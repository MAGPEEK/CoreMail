/**
 * v9.1: shared and delegated mailboxes over IMAP (RFC 2342 NAMESPACE, RFC 4314 rights).
 *
 *   personal        ""             delimiter "."   the user's own mailbox (unchanged)
 *   other users     "Other Users/" delimiter "/"   mailboxes delegated to the user (MailboxDelegate)
 *   shared          "Shared/"      delimiter "/"   Shared Mailboxes (FULL_ACCESS / READ_ONLY)
 *
 * A foreign folder is named  <prefix>/<address>/<folder path>, e.g.
 * "Shared/team@example.com/INBOX" or "Other Users/alice@example.com/Archive/2025"
 * (the "." hierarchy of the stored folder name becomes "/"). The address level is
 * not a mailbox (\Noselect). "/" is the delimiter of these namespaces because the
 * addresses contain "." (the personal delimiter); folder names that contain "/"
 * themselves cannot be expressed and are not listed there.
 *
 * Access follows @coremail/storage `listVisibleForeignMailboxes` (mailbox-level
 * grants — the JMAP/REST policy — plus, w3, mailboxes reached through folder
 * permissions); what the user may do in a folder is decided per folder by the
 * central check `loadMailboxFolderAccess` (folder-access.ts). Both are cached
 * per session for at most IMAP_SHARED_ACCESS_CACHE_MS (≤ 30 s) and re-read
 * without the cache on SELECT/EXAMINE and before every write; a
 * `permission-change` event drops every cache, so a revoked permission takes
 * effect with the next command.
 */
import {
  prisma, listVisibleForeignMailboxes, isMailboxMapped, loadMailboxFolderAccess, accessToFolder,
  canSeeFolder, canReadFolder, hasAnyWriteRight,
  type AccessibleMailbox, type FolderAccess, type FolderAccessDb, type ForeignMailboxKind, type MailboxFolderAccess,
} from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { type ImapSession, sendUntagged } from '../session/state.js';
import { canonicalInbox, decodeMutf7, storedCandidates } from './mailbox-name.js';

const log = createLogger('imap:namespaces');

export const PERSONAL_DELIMITER = '.';
export const FOREIGN_DELIMITER = '/';

export { OWNER_RIGHTS, FULL_ACCESS_RIGHTS } from './acl-rights.js';
/** READ_ONLY: lookup + read (no "s": the \Seen state cannot be changed either). */
export const READ_ONLY_RIGHTS = 'lr';

/** The user's own mailbox: every right on every folder. */
const OWN_MAILBOX_ACCESS = (mailboxId: string): MailboxFolderAccess => ({ mailboxId, level: 'owner', rights: null });

// ─── Configuration ───────────────────────────────────────────────────────────

export interface NamespaceConfig {
  /** Prefix root of the "Other Users" namespace (delegations), null = disabled. */
  otherUsers: string | null;
  /** Prefix root of the "Shared" namespace (Shared Mailboxes), null = disabled. */
  shared: string | null;
  /** Lifetime of the per-session access cache in ms (0–30000). */
  cacheMs: number;
  /**
   * 10.24: the foreign namespaces use "." like the personal one
   * (ServerSettings.imapSharedDotDelimiter) — for clients that know a single
   * delimiter per account. The address level is then a dot-free label (levelOf).
   */
  dotDelimiter: boolean;
}

const DISABLED = new Set(['', 'off', 'none', 'false', 'disabled']);
export const DEFAULT_OTHER_USERS_PREFIX = 'Other Users';
export const DEFAULT_SHARED_PREFIX = 'Shared';
export const MAX_ACCESS_CACHE_MS = 30_000;

/**
 * A namespace prefix root from the environment: printable ASCII without the
 * hierarchy delimiters, wildcards, quotes or backslash, not INBOX. A trailing
 * "/" is accepted and dropped. undefined → default, disabled words → null,
 * invalid → default (with a warning).
 */
export function parseNamespacePrefix(value: string | undefined, fallback: string): string | null {
  if (value === undefined) return fallback;
  const v = value.trim().replace(/\/+$/, '');
  if (DISABLED.has(v.toLowerCase())) return null;
  if (v.length > 64 || !/^[\x20-\x7e]+$/.test(v) || /[./%*"\\]/.test(v) || v.toUpperCase() === 'INBOX' || v !== v.trim()) {
    log.warn({ value, fallback }, 'invalid IMAP namespace prefix — using the default');
    return fallback;
  }
  return v;
}

export function loadNamespaceConfig(env: NodeJS.ProcessEnv = process.env): NamespaceConfig {
  const otherUsers = parseNamespacePrefix(env['IMAP_NAMESPACE_OTHER_USERS'], DEFAULT_OTHER_USERS_PREFIX);
  let shared = parseNamespacePrefix(env['IMAP_NAMESPACE_SHARED'], DEFAULT_SHARED_PREFIX);
  if (otherUsers !== null && shared !== null && otherUsers.toLowerCase() === shared.toLowerCase()) {
    log.warn({ otherUsers, shared }, 'IMAP namespace prefixes must differ — Shared namespace disabled');
    shared = null;
  }
  const raw = Number(env['IMAP_SHARED_ACCESS_CACHE_MS'] ?? MAX_ACCESS_CACHE_MS);
  const cacheMs = Number.isFinite(raw) ? Math.min(Math.max(Math.trunc(raw), 0), MAX_ACCESS_CACHE_MS) : MAX_ACCESS_CACHE_MS;
  return { otherUsers, shared, cacheMs, dotDelimiter: false };
}

let config: NamespaceConfig = loadNamespaceConfig();

export function namespaceConfig(): NamespaceConfig {
  return config;
}

/** Replaces the configuration (tests, or a reload). */
export function setNamespaceConfig(next: NamespaceConfig): void {
  config = next;
  invalidateAccessCaches();
}

/** Hierarchy delimiter of the foreign namespaces: "/" by default, "." in the 10.24 dot mode. */
export function foreignDelimiter(): string {
  return config.dotDelimiter ? PERSONAL_DELIMITER : FOREIGN_DELIMITER;
}

/** 10.24: turns the dot mode on or off (ServerSettings reload); client names change, caches drop. */
export function setForeignDotDelimiter(on: boolean): void {
  if (config.dotDelimiter !== on) setNamespaceConfig({ ...config, dotDelimiter: on });
}

// Dot mode: the address level of each foreign mailbox, assigned when a session's list is loaded.
const dotLevels = new WeakMap<object, string>();

/** Pure: a dot-free label — the display name without . / % * " \ and control characters, else the address with "_" for ".". */
export function dotLabel(a: Pick<AccessibleMailbox, 'email' | 'displayName'>): string {
  // listVisibleForeignMailboxes falls back to the address as display name
  const shown = a.displayName && a.displayName.toLowerCase() !== a.email.toLowerCase() ? a.displayName : '';
  // control, format (zero-width, bidi) and unassigned characters go too, so look-alikes cannot hide
  const name = [...shown.normalize('NFC').replace(/[./%*"\\\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim()].slice(0, 64).join('').trim();
  return name || a.email.replace(/\./g, '_');
}

/**
 * Pure: dot-mode labels for one list, unique per namespace (any case). Equal
 * labels get the address added; labels that still collide (display names are
 * user-chosen) get a token of the mailbox id, at last the whole id.
 */
export function assignDotLevels(list: readonly AccessibleMailbox[]): Map<AccessibleMailbox, string> {
  const labels = new Map(list.map((a) => [a, dotLabel(a)] as const));
  const steps: Array<(a: AccessibleMailbox, l: string) => string> = [
    (a, l) => `${l} (${a.email.replace(/\./g, '_')})`,
    (a, l) => `${l} [${a.mailboxId.slice(-8)}]`,
    (a) => `${dotLabel(a)} [${a.mailboxId}]`,
  ];
  for (const step of steps) {
    const count = new Map<string, number>();
    const key = (a: AccessibleMailbox): string => `${a.kind}:${labels.get(a)!.toLowerCase()}`;
    for (const a of list) count.set(key(a), (count.get(key(a)) ?? 0) + 1);
    const dup = list.filter((a) => (count.get(key(a)) ?? 0) > 1);
    if (dup.length === 0) break;
    for (const a of dup) labels.set(a, step(a, labels.get(a)!));
  }
  return labels;
}

/**
 * A name reserved for the foreign namespaces: one parseForeignName takes, or in
 * dot mode also the "/" spelling of 9.1 — a personal folder created under it
 * would vanish (hidden) once the mode is switched back.
 */
export function isReservedName(name: string): boolean {
  if (parseForeignName(name) !== null) return true;
  if (!config.dotDelimiter) return false;
  const lower = name.toLowerCase();
  return [config.shared, config.otherUsers].some((p) => p !== null && lower.startsWith(`${p.toLowerCase()}${FOREIGN_DELIMITER}`));
}

/** The address level of a foreign mailbox in client names: its address, or in dot mode its label. */
export function levelOf(a: Pick<AccessibleMailbox, 'email' | 'displayName'>): string {
  return config.dotDelimiter ? (dotLevels.get(a) ?? dotLabel(a)) : a.email;
}

export function prefixOf(kind: ForeignMailboxKind): string | null {
  return kind === 'shared' ? config.shared : config.otherUsers;
}

/** The untagged NAMESPACE response (RFC 2342 §5). */
export function namespaceResponse(): string {
  const d = foreignDelimiter();
  const ns = (prefix: string | null): string => (prefix === null ? 'NIL' : `(("${prefix}${d}" "${d}"))`);
  return `NAMESPACE (("" "${PERSONAL_DELIMITER}")) ${ns(config.otherUsers)} ${ns(config.shared)}`;
}

// ─── Access (cached per session, ≤ 30 s) ─────────────────────────────────────

let generation = 0;

/** Drops every session's cached access list (auth invalidation event, tests). */
export function invalidateAccessCaches(): void {
  generation++;
}

/**
 * The foreign mailboxes the session's user may currently open (enabled
 * namespaces only). `fresh` bypasses the cache (SELECT and writes).
 */
export async function foreignMailboxes(session: ImapSession, fresh = false): Promise<AccessibleMailbox[]> {
  if (!session.userId || (config.otherUsers === null && config.shared === null)) return [];
  const cached = session.foreignAccess;
  const now = Date.now();
  if (!fresh && cached && cached.gen === generation && cached.userId === session.userId && now - cached.at < config.cacheMs) {
    return cached.list;
  }
  const gen = generation;
  const all = await listVisibleForeignMailboxes(prisma as unknown as FolderAccessDb, session.userId);
  const list = all.filter((a) => prefixOf(a.kind) !== null && !a.email.includes(FOREIGN_DELIMITER));
  if (config.dotDelimiter) for (const [a, l] of assignDotLevels(list)) dotLevels.set(a, l);
  session.foreignAccess = { userId: session.userId, at: now, gen, list };
  session.folderAccess = new Map();
  return list;
}

/**
 * w3: the user's rights on the folders of a foreign mailbox (cached per
 * session like the access list; `fresh` bypasses the cache). `access` null =
 * the own mailbox.
 */
export async function mailboxFolderAccess(session: ImapSession, access: AccessibleMailbox | null, fresh = false): Promise<MailboxFolderAccess> {
  if (!access) return OWN_MAILBOX_ACCESS(session.mailboxId ?? '');
  const cache = session.folderAccess ??= new Map();
  const hit = cache.get(access.mailboxId);
  const now = Date.now();
  if (!fresh && hit && hit.gen === generation && now - hit.at < config.cacheMs) return hit.value;
  const gen = generation;
  const value = await loadMailboxFolderAccess(prisma as unknown as FolderAccessDb, session.userId ?? '', access);
  cache.set(access.mailboxId, { gen, at: now, value });
  return value;
}

/**
 * 9.4 auto-mapping: the foreign mailboxes LIST shows — auto-mapped grants and
 * those the user added (UserSettings.addedSharedMailboxes). SELECT / STATUS /
 * APPEND of a name still work for every accessible mailbox (access ≠ listing).
 */
export async function listedForeignMailboxes(session: ImapSession): Promise<AccessibleMailbox[]> {
  const all = await foreignMailboxes(session);
  if (all.every((a) => a.autoMap) || !session.userId) return all;
  let added: string[] = [];
  try {
    const s = await prisma.userSettings.findUnique({ where: { userId: session.userId }, select: { addedSharedMailboxes: true } });
    added = s?.addedSharedMailboxes ?? [];
  } catch (err) {
    log.warn({ err, id: session.id }, 'IMAP LIST: added shared mailboxes unavailable — listing auto-mapped ones only');
  }
  const set = new Set(added);
  return all.filter((a) => isMailboxMapped(a, set));
}

// ─── Names ───────────────────────────────────────────────────────────────────

/** A decoded mailbox name inside a foreign namespace. */
export interface ForeignName {
  kind: ForeignMailboxKind;
  /** Lower-cased address; '' for the namespace root itself. */
  email: string;
  /**
   * Folder name in the target mailbox's own ("."-delimited) form; null for the
   * namespace root or an address level; undefined when the path is invalid
   * (empty level, a "." inside a level).
   */
  path: string | null | undefined;
}

/** Parses a decoded (UTF-8) name; null when it belongs to the personal namespace. */
export function parseForeignName(name: string): ForeignName | null {
  const d = foreignDelimiter();
  for (const kind of ['delegated', 'shared'] as const) {
    const prefix = prefixOf(kind);
    if (prefix === null) continue;
    if (name.length < prefix.length + 1 || name.slice(0, prefix.length + 1).toLowerCase() !== `${prefix.toLowerCase()}${d}`) continue;
    const rest = name.slice(prefix.length + 1);
    if (rest === '') return { kind, email: '', path: null };
    const slash = rest.indexOf(d);
    const email = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
    if (slash === -1 || slash === rest.length - 1) return { kind, email, path: null };
    const segments = rest.slice(slash + 1).split(d);
    if (segments.some((s) => s === '' || s.includes(PERSONAL_DELIMITER))) return { kind, email, path: undefined };
    if (config.dotDelimiter) {
      const stored = DOT_DEFAULT_STORED.get(dotKey(segments[0]!));
      if (stored) segments[0] = stored;
      // the stored default names themselves are not the client's names in dot mode
      else if (DOT_DEFAULT_NAMES.has(canonicalInbox(segments[0]!))) return { kind, email, path: undefined };
    }
    return { kind, email, path: canonicalInbox(segments.join(PERSONAL_DELIMITER)) };
  }
  return null;
}

/**
 * 10.24.2 dot mode: the default folders of a foreign mailbox go out under the names the webmail
 * shows. A single-delimiter client (Outlook via its cloud sync) drops a foreign folder named
 * like one of its own default folders (INBOX, Sent, …). Top level only; stored names match exactly, shown names in any case.
 */
const DOT_DEFAULT_NAMES = new Map<string, string>([
  ['INBOX', 'Posteingang'], ['Drafts', 'Entwürfe'], ['Sent', 'Gesendete Elemente'],
  ['Trash', 'Gelöschte Elemente'], ['Junk', 'Junk-E-Mail'], ['Archive', 'Archiv'],
]);
const DOT_DEFAULT_STORED = new Map([...DOT_DEFAULT_NAMES].map(([stored, shown]) => [shown.toLowerCase(), stored]));
// names keep in step with the webmail's default folder names (web-client lib/folderPermissions.ts)
const dotKey = (name: string): string => name.normalize('NFC').toLowerCase();
/** Folder names already warned about (a LIST runs every few seconds); cleared at 1000 entries. */
const warnedHidden = new Set<string>();

/** Pure: the dot-mode client form of a foreign folder name ("." hierarchy); null when it collides with a default folder's name. */
export function dotFolderName(displayName: string): string | null {
  const [top, ...rest] = displayName.split(PERSONAL_DELIMITER);
  // stored names match exactly (folders are looked up case-sensitively): "sent" stays "sent"
  const shown = DOT_DEFAULT_NAMES.get(canonicalInbox(top!));
  if (shown) return [shown, ...rest].join(PERSONAL_DELIMITER);
  // a real folder named like a default folder's shown name ("Archiv") would shadow it: not listed
  if (!DOT_DEFAULT_STORED.has(dotKey(top!))) return displayName;
  if (!warnedHidden.has(top!)) {
    if (warnedHidden.size >= 1000) warnedHidden.clear();
    warnedHidden.add(top!);
    log.warn({ folder: top }, 'IMAP dot mode: foreign folder hidden, its name is a default folder\'s shown name (rename it in the webmail)');
  }
  return null;
}

/**
 * Client name of a folder of a foreign mailbox (decoded form); null when the
 * folder name cannot be expressed (contains "/").
 */
export function foreignClientName(access: Pick<AccessibleMailbox, 'kind' | 'email' | 'displayName'>, displayName: string): string | null {
  const prefix = prefixOf(access.kind);
  if (prefix === null) return null;
  if (config.dotDelimiter) {
    const folder = dotFolderName(displayName);
    return folder === null ? null : `${prefix}${PERSONAL_DELIMITER}${levelOf(access)}${PERSONAL_DELIMITER}${folder}`;
  }
  if (displayName.includes(FOREIGN_DELIMITER)) return null;
  return `${prefix}${FOREIGN_DELIMITER}${access.email}${FOREIGN_DELIMITER}${displayName.split(PERSONAL_DELIMITER).join(FOREIGN_DELIMITER)}`;
}

/** Decodes a client mailbox name (modified UTF-7 for rev1 clients) without INBOX canonicalisation. */
export function decodeClientName(session: ImapSession, raw: string): string {
  return session.imap4rev2Enabled ? raw : (decodeMutf7(raw) ?? raw);
}

/** Stored folder name in `mailboxId` for a (decoded) folder name — UTF-8 row first, then a legacy modified UTF-7 row. */
export async function storedNameIn(mailboxId: string, name: string): Promise<string> {
  const candidates = storedCandidates(name);
  if (candidates.length === 1) return name;
  const rows: Array<{ name: string }> = await prisma.folder.findMany({
    where: { mailboxId, name: { in: candidates } },
    select: { name: true },
  });
  if (rows.some((r) => r.name === name)) return name;
  return rows[0]?.name ?? name;
}

/** A mailbox name resolved to the mailbox (own or foreign) it lives in. */
export interface MailboxTarget {
  mailboxId: string;
  /** Folder name in the target mailbox, as the client means it (decoded, "." hierarchy). */
  folderName: string;
  /** Stored row name to look up (legacy rows resolved). */
  storedName: string;
  /** null = the user's own mailbox. */
  foreign: AccessibleMailbox | null;
  /** Hierarchy delimiter of the name on the wire. */
  delimiter: string;
  /** w3: the user's rights on the folders of the target mailbox. */
  folders: MailboxFolderAccess;
}

/** The rights of the user on one folder of a target mailbox. */
export function folderAccessIn(target: Pick<MailboxTarget, 'folders'>, folderId: string): FolderAccess {
  return accessToFolder(target.folders, folderId);
}

/** Top-level folders of a foreign mailbox need mailbox-level write access (own / FULL_ACCESS). */
export function mayCreateTopLevel(target: Pick<MailboxTarget, 'folders'>): boolean {
  return target.folders.level !== 'grants';
}

export type ResolveResult =
  | { ok: true; target: MailboxTarget }
  /** The name is in a foreign namespace but names no folder the user may open (no oracle). */
  | { ok: false; reason: 'nonexistent' | 'noselect' };

/**
 * Resolves a mailbox name sent by the client. Foreign names resolve only with a
 * current permission; anything else is reported exactly like a missing mailbox.
 */
export async function resolveMailbox(session: ImapSession, raw: string, fresh = false): Promise<ResolveResult> {
  const decoded = decodeClientName(session, raw);
  const foreign = parseForeignName(decoded);
  if (!foreign) {
    if (!session.mailboxId || isReservedName(decoded)) return { ok: false, reason: 'nonexistent' };
    const folderName = canonicalInbox(decoded);
    return {
      ok: true,
      target: {
        mailboxId: session.mailboxId, folderName, storedName: await storedNameIn(session.mailboxId, folderName),
        foreign: null, delimiter: PERSONAL_DELIMITER, folders: OWN_MAILBOX_ACCESS(session.mailboxId),
      },
    };
  }
  if (foreign.path === undefined) return { ok: false, reason: 'nonexistent' };
  const matches = (await foreignMailboxes(session, fresh)).filter((a) => a.kind === foreign.kind && levelOf(a).toLowerCase() === foreign.email);
  // never guess between two mailboxes (labels are unique, this is the safety net)
  const access = matches.length === 1 ? matches[0] : undefined;
  if (!access) return { ok: false, reason: 'nonexistent' };
  if (foreign.path === null) return { ok: false, reason: 'noselect' };
  return {
    ok: true,
    target: {
      mailboxId: access.mailboxId, folderName: foreign.path, storedName: await storedNameIn(access.mailboxId, foreign.path),
      foreign: access, delimiter: foreignDelimiter(), folders: await mailboxFolderAccess(session, access, fresh),
    },
  };
}

/**
 * Resolves a name and loads its folder (with the mailbox row) and the user's
 * rights on it; null when it does not exist or — w3 — is a foreign folder the
 * user can neither see nor read (reported like a missing mailbox, no oracle).
 */
export async function findTargetFolder(session: ImapSession, raw: string, fresh = false) {
  const resolved = await resolveMailbox(session, raw, fresh);
  if (!resolved.ok) return null;
  const { target } = resolved;
  const folder = await prisma.folder.findFirst({
    where: { mailboxId: target.mailboxId, name: target.storedName },
    include: { mailbox: true },
  });
  if (!folder) return null;
  const access = folderAccessIn(target, folder.id);
  if (!canSeeFolder(access) && !canReadFolder(access)) return null;
  return { ...folder, target, access };
}

/** Client (decoded) name of a target folder after a rename etc. */
export function clientNameOf(target: Pick<MailboxTarget, 'foreign'>, folderName: string): string {
  return target.foreign ? (foreignClientName(target.foreign, folderName) ?? folderName) : folderName;
}

// ─── The selected foreign mailbox ────────────────────────────────────────────

/**
 * Re-checks the permission for a selected foreign folder. A downgrade to
 * read-only makes the view read-only; a revocation of the right to read the
 * folder closes it (`* OK [CLOSED]`, RFC 7162 §3.2.11 / RFC 9051 §7.1) and
 * returns false.
 */
export async function revalidateSelected(session: ImapSession, fresh: boolean): Promise<boolean> {
  const view = session.selected;
  if (!view?.foreign) return true;
  let folderAccess: FolderAccess | null = null;
  try {
    const access = (await foreignMailboxes(session, fresh)).find((a) => a.mailboxId === view.mailboxId && a.kind === view.foreign!.kind);
    if (access) folderAccess = accessToFolder(await mailboxFolderAccess(session, access, fresh), view.folderId);
  } catch (err) {
    // Fail closed: no access without a successful check.
    log.warn({ err, id: session.id }, 'IMAP: shared mailbox permission check failed');
    folderAccess = null;
  }
  if (session.selected !== view) return true;
  if (!folderAccess || !canReadFolder(folderAccess)) {
    session.selected = null;
    if (session.state === 'SELECTED') session.state = 'AUTHENTICATED';
    sendUntagged(session, 'OK [CLOSED] Access to the selected mailbox was revoked');
    log.info({ id: session.id, mailboxId: view.mailboxId }, 'IMAP: selected shared mailbox closed — permission revoked');
    return false;
  }
  view.access = folderAccess;
  if (!hasAnyWriteRight(folderAccess) && !view.noWrite) {
    view.noWrite = true;
    view.readOnly = true;
  }
  return true;
}

/** The user's current rights on the selected folder (the own mailbox: everything). */
export function viewAccess(view: NonNullable<ImapSession['selected']>): FolderAccess {
  return view.access ?? { level: 'owner', rights: 0 };
}

/**
 * Fresh permission check before a write to the selected folder: its current
 * rights, or null when the view is read-only (EXAMINE, no write right) or the
 * permission is gone.
 */
export async function selectedWriteAccess(session: ImapSession): Promise<FolderAccess | null> {
  const view = session.selected;
  if (!view) return null;
  if (view.foreign && !(await revalidateSelected(session, true))) return null;
  if (session.selected !== view || view.noWrite || view.readOnly) return null;
  return viewAccess(view);
}

export const NOPERM = '[NOPERM] Permission denied';

/**
 * NOPERM text for a CREATE / RENAME target that lies in a foreign namespace but
 * names no folder the user may write: says that the prefix is reserved (the same
 * text whether or not the address exists — no oracle). Personal folders can
 * therefore never be created under "Shared/" or "Other Users/".
 */
export function reservedNamePerm(session: ImapSession, raw: string): string {
  const parsed = parseForeignName(decodeClientName(session, raw));
  const prefix = parsed ? prefixOf(parsed.kind) : null;
  return prefix === null
    ? NOPERM
    : `[NOPERM] Permission denied: names under "${prefix}${foreignDelimiter()}" are reserved for shared and delegated mailboxes`;
}
