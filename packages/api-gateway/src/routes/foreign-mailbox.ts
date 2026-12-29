/**
 * 9.3: folder and message operations on a FOREIGN mailbox — a Shared Mailbox or a
 * delegated user mailbox — with the same request/response shapes as /api/v1/mail,
 * so the webmail drives every mailbox with one set of components (only the API
 * base differs):
 *
 *   /api/v1/mail/shared-mailboxes/:id/...     :id = SharedMailbox id
 *   /api/v1/mail/delegated-mailboxes/:id/...  :id = Mailbox id (GET /mail/delegated-mailboxes)
 *
 * The pre-9.3 routes /api/v1/user/shared-mailboxes/:id/{folders,messages} keep their
 * old request/response contract (routes/user.ts, "compat") — this router is not
 * mounted there.
 *
 *   GET    /folders                              list (+ isSystem, noSelect, myRights)
 *   POST   /folders              {name, parentId?, color?}          create subfolders
 *   PATCH  /folders/:folderId    {name?, parentId?, color?, …}       folder owner
 *   DELETE /folders/:folderId[?force=true]                           folder owner
 *   POST   /folders/:folderId/empty                                   delete all items
 *   GET    /folders/:folderId/messages?limit&offset                   read
 *   GET|PUT /folders/:folderId/permissions                            w3: folder owner right
 *   GET    /search?q&folderId&limit&offset                            readable folders
 *   GET    /search/suggest?q                                          readable folders (10.2)
 *   GET    /messages/:messageId[?markRead=false]  (marks \Seen only with the edit right)
 *   GET    /messages/:messageId/raw
 *   PATCH  /messages/:messageId  {read?, flagged?, flags?, folderId?} edit / move
 *   DELETE /messages/:messageId[?hard=true]                          delete
 *   POST   /messages/bulk        {ids, action, folderId?}            edit / move / delete
 *   POST   /messages/transfer    {ids, direction, folderId}         10.10: move to / from the OWN mailbox
 *   GET    /folders/:folderId/messages?view=conversations             read (one row per thread)
 *   GET    /threads/:threadId                                         readable folders (no Trash / Junk)
 *   POST   /threads/:threadId/actions {folderId, action, targetFolderId?}  like /messages/bulk
 *
 * The mailbox is resolved through lib/mailbox-access.ts (mailbox-level grants of
 * `listAccessibleMailboxes()` plus — w3 — mailboxes reached through folder
 * permissions); what the caller may do is decided PER FOLDER by the central
 * check of @coremail/storage (folder-access.ts / folder-permissions.ts):
 * FULL_ACCESS = everything, READ_ONLY = read every folder plus what folder
 * permissions add, folder permissions alone = only those folders. SEND_AS /
 * SEND_ON_BEHALF alone, an inactive shared mailbox or a deactivated delegating
 * owner grant nothing. No access / unknown mailbox → 403 NO_ACCESS (no existence
 * oracle); a write without any write right → 403 READ_ONLY, with some write
 * right but not this one → 403 NO_PERMISSION; a folder (or message in a folder)
 * the caller can neither see nor read → 404; a new folder name taken by such a
 * folder → 403 NO_PERMISSION like any other refusal (w3: no name oracle, 409
 * only for folders the caller can list). A folder list shows the visible
 * folders and their ancestors (non-selectable, without counts). Every
 * folder/message lookup is scoped to the resolved mailbox id, and moves never
 * leave it. Message writes go through the storage message store (moveMessages /
 * modifyFlags / touchMessages / expunge); deleting a folder (subfolders only with
 * ?recursive=true) moves the messages of the whole subtree to Trash first
 * (lib/folder-delete.ts). Expunged messages (tombstones) are only reachable
 * through the FULL_ACCESS /recoverable routes. Opening (aggregated), folder
 * create/rename/delete/empty and message move/delete are audited
 * (lib/foreign-audit.ts, mailbox.foreign.*).
 * Categories are per-user and never returned for foreign mailboxes.
 */
import { Router, type Router as RouterType, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import {
  prisma, moveMessages, modifyFlags, touchMessages, expunge, loadRawMessage, folderSubtree,
  reservedFolderPrefix, reservedFolderNameError, isRecoverableItemsName, RECOVERABLE_ITEMS_NAME_ERROR, loadMailboxFolderAccess, accessToFolder, listableFolders,
  canSeeFolder, canReadFolder, canCreateItems, canEditItem, canDeleteItem, canCreateSubfolder, canManageFolder, mayChangeFlags,
  canAdministerFolder, hasWriteRightSomewhere, folderRightsView, reparentedFolders, subfolderAuthorizer, folderNameCollision,
  isMailboxWriteBlocked, OVER_QUOTA_MESSAGE,
  type AccessibleMailbox, type FolderAccess, type FolderAccessDb, type FolderTreeNode, type MailboxFolderAccess,
} from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { protocolSubject, requireAuth } from '../middleware/auth.js';
import { announceFolderListChange, renewFolders } from '@coremail/storage';
import { sendMessageDetail, sendOpenedRaw, sendSmimePart } from '../lib/message-detail.js';
import { getForeignMailbox } from '../lib/mailbox-access.js';
import { checkFolderParent, type FolderLookup } from '../lib/folder-tree.js';
import { contentDisposition, refuseBlockedRaw } from '../lib/attachment-download.js';
import { deleteFolder, folderDeleteFailure, folderDeleteOptions, folderDeleteRefusal } from '../lib/folder-delete.js';
import { emptyFolder } from '../lib/empty-folder.js';
import { auditForeignOpen, auditForeignWrite, type ForeignAuditAction, type ForeignAuditTarget } from '../lib/foreign-audit.js';
import { replaceFolderPermissions, sendFolderPermissions, webmailGranteeDirectory } from '../lib/folder-permissions-api.js';
import { markReadRequested } from '../lib/mark-read.js';
import { messageOrderBy } from '../lib/message-sort.js';
import {
  parseSearchQuery, buildSearchConditions, resolveFolderScope, searchChips, hasCriteria,
  MAX_QUERY_LENGTH, type FolderRef,
} from '../lib/search-query.js';
import { MESSAGE_SUMMARY_SELECT, attachmentPolicyDeps, SYSTEM_FOLDER_NAMES, ThreadActionSchema, parsePaging, suggestRateLimiter, rejectRecoverableTarget, toggleFlag } from './mail.js';
import { isHiddenThreadFolder, listConversations, loadThread, threadIdsInFolder, withThreadId } from '../lib/conversations.js';
import { EMPTY_SUGGESTIONS, loadSuggestions, normalizeSuggestQuery, type SuggestDb } from '../lib/search-suggest.js';
import { isWebmailFeatureEnabled } from '@coremail/storage';
import { listedFolders } from '../lib/client-hidden-folders.js';

const log = createLogger('api:foreign-mailbox');

type Kind = 'shared' | 'delegated';

// Categories are personal (Category.userId) — never part of a foreign mailbox view.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const { categories: _personalCategories, ...FOREIGN_SUMMARY_SELECT } = MESSAGE_SUMMARY_SELECT;

const FOLDER_SELECT = {
  id: true, name: true, displayName: true, parentId: true,
  totalCount: true, unreadCount: true, isFavorite: true, sortOrder: true, color: true, clientHidden: true,
} as const;

const NO_ACCESS = { error: 'Kein Zugriff auf dieses Postfach', code: 'NO_ACCESS' };
const READ_ONLY = { error: 'Nur Lesezugriff auf dieses Postfach', code: 'READ_ONLY' };
// 10.15.1: system flags in their canonical case — a case-only change is a change (and needs its right)
const SYSTEM_FLAGS = ['\\Seen', '\\Answered', '\\Flagged', '\\Deleted', '\\Draft'];
const canonicalFlag = (flag: string): string => SYSTEM_FLAGS.find((s) => s.toLowerCase() === flag.toLowerCase()) ?? flag;
const NO_PERMISSION = { error: 'Keine Berechtigung für diese Aktion in diesem Ordner', code: 'NO_PERMISSION' };

const FolderName = z.string().trim().min(1).max(100).regex(/^[^/\\]+$/, 'Ungültiger Ordnername');
const CreateFolderSchema = z.object({
  name: FolderName.optional(),
  displayName: FolderName.optional(), // pre-9.3 body of the shared-mailbox page
  parentId: z.string().nullable().optional(),
  color: z.string().max(32).nullable().optional(),
});
const PatchFolderSchema = z.object({
  name: FolderName.optional(),
  displayName: FolderName.optional(),
  parentId: z.string().nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  isFavorite: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});
const PatchMessageSchema = z.object({
  flags: z.array(z.string().max(64)).max(50).optional(),
  folderId: z.string().optional(),
  read: z.boolean().optional(),
  flagged: z.boolean().optional(),
});
const BulkActionSchema = z.object({
  ids: z.array(z.string()).min(1).max(500),
  action: z.enum(['read', 'unread', 'flag', 'unflag', 'pin', 'unpin', 'move', 'delete', 'archive', 'spam', 'notSpam']),
  folderId: z.string().optional(),
});
/** 10.10: 'in' = own mailbox → this mailbox, 'out' = this mailbox → own mailbox. */
const TransferSchema = z.object({
  ids: z.array(z.string()).min(1).max(500),
  direction: z.enum(['in', 'out']),
  folderId: z.string().min(1),
});

/** The resolved mailbox of a request with the caller's rights on its folders. */
interface Foreign {
  entry: AccessibleMailbox;
  rights: MailboxFolderAccess;
  userId: string;
}

const accessOf = (f: Foreign, folderId: string): FolderAccess => accessToFolder(f.rights, folderId);
const ownItem = (f: Foreign, m: { createdBy?: string | null }): boolean => m.createdBy === f.userId;

/** 403 for a refused write: READ_ONLY without any write right in the mailbox, else NO_PERMISSION. */
function refuse(f: Foreign, res: Response): void {
  res.status(403).json(hasWriteRightSomewhere(f.rights) ? NO_PERMISSION : READ_ONLY);
}

/**
 * Resolves the mailbox of the request (`:id` of the mount path) for the caller.
 * Answers 403 itself and returns null when access is missing; for a write
 * (`mode`) without any write right in the mailbox, 403 READ_ONLY.
 */
async function resolve(kind: Kind, req: Request, res: Response, mode: 'read' | 'write'): Promise<Foreign | null> {
  const id = String((req.params as { id?: string }).id ?? '');
  const userId = req.apiUser!.userId;
  const entry = await getForeignMailbox(userId, kind, id);
  if (!entry) { res.status(403).json(NO_ACCESS); return null; }
  const rights = await loadMailboxFolderAccess(prisma as unknown as FolderAccessDb, userId, entry);
  const f: Foreign = { entry, rights, userId };
  if (mode === 'write' && !hasWriteRightSomewhere(rights)) { res.status(403).json(READ_ONLY); return null; }
  // 9.4: mailbox access audit — one "opened" entry per user, mailbox and hour
  auditForeignOpen(req, auditTarget(kind, req, entry));
  return f;
}

function auditTarget(kind: Kind, req: Request, access: AccessibleMailbox): ForeignAuditTarget {
  return {
    kind,
    id: kind === 'shared' ? (access.sharedMailboxId ?? String((req.params as { id?: string }).id ?? '')) : access.mailboxId,
    mailboxId: access.mailboxId,
    email: access.email,
  };
}

/** A folder of the mailbox the caller can see or read (null + 404 otherwise). */
async function folderIn(f: Foreign, folderId: string, res: Response) {
  const folder = await prisma.folder.findFirst({ where: { id: folderId, mailboxId: f.entry.mailboxId } });
  const access = folder ? accessOf(f, folder.id) : null;
  if (!folder || !access || (!canSeeFolder(access) && !canReadFolder(access))) {
    res.status(404).json({ error: 'Ordner nicht gefunden' });
    return null;
  }
  return { folder, access };
}

/** A live message of the mailbox in a folder the caller may read (null + 404 otherwise). */
async function messageIn<T extends { folderId: string }>(f: Foreign, found: T | null, res: Response): Promise<T | null> {
  if (!found || !canReadFolder(accessOf(f, found.folderId))) { res.status(404).json({ error: 'Nachricht nicht gefunden' }); return null; }
  return found;
}

function rejectFolderName(name: string | undefined, res: Response): boolean {
  if (name === undefined) return false;
  if (isRecoverableItemsName(name)) { res.status(400).json({ error: RECOVERABLE_ITEMS_NAME_ERROR, code: 'RESERVED_FOLDER_NAME' }); return true; }
  const prefix = reservedFolderPrefix(name);
  if (prefix) { res.status(400).json({ error: reservedFolderNameError(prefix), code: 'RESERVED_FOLDER_NAME' }); return true; }
  if (SYSTEM_FOLDER_NAMES.has(name)) { res.status(400).json({ error: 'Reservierter Systemordner-Name' }); return true; }
  return false;
}

/** Audit a write in the foreign mailbox (A3). */
function auditWrite(kind: Kind, req: Request, f: Foreign, action: ForeignAuditAction, changes: Record<string, unknown>): void {
  auditForeignWrite(req, auditTarget(kind, req, f.entry), action, changes);
}

/** May a folder get a new parent (null = top level)? Top-level folders need mailbox-level write access. */
function mayPlaceUnder(f: Foreign, parentId: string | null): boolean {
  return parentId ? canCreateSubfolder(accessOf(f, parentId)) : f.rights.level !== 'grants';
}

/** Placeholder id of a folder about to be created (reshapesOthers). */
const NEW_FOLDER = 'new:folder';

/** Every folder of the mailbox as a tree node (permission inheritance, w3 review checks). */
function mailboxTree(f: Foreign): Promise<FolderTreeNode[]> {
  return prisma.folder.findMany({ where: { mailboxId: f.entry.mailboxId }, select: { id: true, name: true, parentId: true } });
}

/**
 * w3 review: would a grantee's folder change move OTHER folders of the mailbox
 * (a folder's parent may come from another folder's name, storage
 * folder-permissions.ts)? Moved folders could fall into the reach of the
 * grantee's "apply to subfolders" grants — refused. Mailbox-level access: no limit.
 */
async function reshapesOthers(f: Foreign, change: (tree: FolderTreeNode[]) => FolderTreeNode[], exempt: string[] = []): Promise<boolean> {
  if (f.rights.level !== 'grants') return false;
  const tree = await mailboxTree(f);
  return reparentedFolders(tree, change(tree), new Set(exempt)).length > 0;
}

/**
 * w3 scope leaks: is the wanted name taken only by folders the caller cannot
 * see? The change is then refused like any other (403), never answered with
 * "already exists" — a grantee cannot probe the names of hidden folders.
 */
async function takenByHiddenFolder(f: Foreign, takenIds: string[]): Promise<boolean> {
  if (f.rights.level !== 'grants') return false;
  return folderNameCollision(await mailboxTree(f), f.rights, takenIds) === 'hidden';
}

/** Route-level auth (the router is mounted next to other routers on the same prefix). */
const auth = (req: Request, res: Response, next: NextFunction): void => requireAuth(req, res, next);

export function createForeignMailboxRouter(kind: Kind): RouterType {
  const r: RouterType = Router({ mergeParams: true });

  // ── Folders ───────────────────────────────────────────────────────────────
  r.get('/folders', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return;
    const folders = await prisma.folder.findMany({
      where: { mailboxId: f.entry.mailboxId },
      select: FOLDER_SELECT,
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    // w3: folder permissions — visible folders plus their path; a path entry shows no counts
    const shown = new Map(listableFolders(listedFolders(folders), f.rights).map((l) => [l.id, l.noSelect]));
    res.json(folders.filter((x) => shown.has(x.id)).map((x) => {
      const noSelect = shown.get(x.id) === true;
      return {
        ...x,
        ...(noSelect ? { totalCount: 0, unreadCount: 0 } : {}),
        isSystem: SYSTEM_FOLDER_NAMES.has(x.name),
        noSelect,
        myRights: folderRightsView(accessOf(f, x.id)),
      };
    }));
  });

  r.post('/folders', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const rawName = (req.body as { name?: unknown; displayName?: unknown } | undefined)?.name
      ?? (req.body as { displayName?: unknown } | undefined)?.displayName;
    if (typeof rawName === 'string' && rejectFolderName(rawName.trim(), res)) return;
    const parsed = CreateFolderSchema.safeParse(req.body ?? {});
    const name = parsed.success ? (parsed.data.name ?? parsed.data.displayName) : undefined;
    if (!parsed.success || !name) { res.status(400).json({ error: 'Ungültiger Ordnername' }); return; }

    const parentId = parsed.data.parentId ?? null;
    if (parentId) {
      const parent = await prisma.folder.findFirst({ where: { id: parentId, mailboxId: f.entry.mailboxId } });
      if (!parent) { res.status(404).json({ error: 'Übergeordneter Ordner nicht gefunden' }); return; }
    }
    if (!mayPlaceUnder(f, parentId)) { refuse(f, res); return; }
    const exists = await prisma.folder.findFirst({ where: { mailboxId: f.entry.mailboxId, name } });
    if (exists && await takenByHiddenFolder(f, [exists.id])) { refuse(f, res); return; }
    if (exists) { res.status(409).json({ error: 'Ordner existiert bereits' }); return; }
    if (await reshapesOthers(f, (tree) => [...tree, { id: NEW_FOLDER, name, parentId }])) { refuse(f, res); return; }
    const folder = await prisma.folder.create({
      data: {
        mailboxId: f.entry.mailboxId,
        name,
        displayName: name,
        ...(parentId ? { parentId } : {}),
        ...(parsed.data.color ? { color: parsed.data.color } : {}),
      },
      select: FOLDER_SELECT,
    });
    auditWrite(kind, req, f, 'mailbox.foreign.folder.create', { folderId: folder.id, name, parentId });
    announceFolderListChange(f.entry.mailboxId);
    res.status(201).json({ ...folder, isSystem: false });
  });

  r.patch('/folders/:folderId', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const { folderId } = req.params as { folderId: string };
    const rawName = (req.body as { name?: unknown } | undefined)?.name ?? (req.body as { displayName?: unknown } | undefined)?.displayName;
    if (typeof rawName === 'string' && reservedFolderPrefix(rawName)) { rejectFolderName(rawName.trim(), res); return; }
    const parsed = PatchFolderSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
    const found = await folderIn(f, folderId, res);
    if (!found) return;
    const { folder } = found;
    if (!canManageFolder(found.access)) { refuse(f, res); return; }

    const name = parsed.data.name ?? parsed.data.displayName;
    const isSystem = SYSTEM_FOLDER_NAMES.has(folder.name);
    if (name !== undefined && name !== folder.name) {
      if (isSystem) { res.status(400).json({ error: 'Systemordner kann nicht umbenannt werden' }); return; }
      if (rejectFolderName(name, res)) return;
      const collision = await prisma.folder.findFirst({
        where: { mailboxId: f.entry.mailboxId, name, id: { not: folderId } },
      });
      if (collision && await takenByHiddenFolder(f, [collision.id])) { refuse(f, res); return; }
      if (collision) { res.status(409).json({ error: 'Name bereits vergeben' }); return; }
    }
    if (parsed.data.parentId !== undefined && parsed.data.parentId !== folder.parentId) {
      if (isSystem) { res.status(400).json({ error: 'Systemordner kann nicht verschoben werden' }); return; }
      if (parsed.data.parentId) {
        const check = await checkFolderParent(prisma as unknown as FolderLookup, folderId, parsed.data.parentId, f.entry.mailboxId);
        if (!check.ok) { res.status(check.status).json({ error: check.error }); return; }
      }
      if (!mayPlaceUnder(f, parsed.data.parentId)) { refuse(f, res); return; }
    }

    const before = { name: folder.name, parentId: folder.parentId };
    const renamedOrMoved = (name !== undefined && name !== before.name)
      || (parsed.data.parentId !== undefined && parsed.data.parentId !== before.parentId);
    const moved = (x: FolderTreeNode): FolderTreeNode => ({
      ...x, name: name ?? x.name, parentId: parsed.data.parentId !== undefined ? parsed.data.parentId : x.parentId ?? null,
    });
    if (renamedOrMoved && await reshapesOthers(f, (tree) => tree.map((x) => (x.id === folderId ? moved(x) : x)), [folderId])) {
      refuse(f, res);
      return;
    }
    // 10.10.4: a new name may be one an IMAP client still caches for another folder
    if (renamedOrMoved) await prisma.$transaction((tx) => renewFolders(tx, f.entry.mailboxId, [folderId]));
    const updated = await prisma.folder.update({
      where: { id: folderId },
      data: {
        ...(name !== undefined && !isSystem ? { name, displayName: name } : {}),
        ...(parsed.data.parentId !== undefined ? { parentId: parsed.data.parentId } : {}),
        ...(parsed.data.color !== undefined ? { color: parsed.data.color } : {}),
        ...(parsed.data.isFavorite !== undefined ? { isFavorite: parsed.data.isFavorite } : {}),
        ...(parsed.data.sortOrder !== undefined ? { sortOrder: parsed.data.sortOrder } : {}),
      },
      select: FOLDER_SELECT,
    });
    if (renamedOrMoved) {
      auditWrite(kind, req, f, 'mailbox.foreign.folder.update', {
        folderId, from: before, to: { name: updated.name, parentId: updated.parentId },
      });
    }
    announceFolderListChange(f.entry.mailboxId);
    res.json({ ...updated, isSystem });
  });

  r.delete('/folders/:folderId', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const { folderId } = req.params as { folderId: string };
    const found = await folderIn(f, folderId, res);
    if (!found) return;
    const { folder } = found;
    if (SYSTEM_FOLDER_NAMES.has(folder.name)) {
      res.status(400).json({ error: 'Systemordner kann nicht gelöscht werden' }); return;
    }
    // Subfolders: 409 FOLDER_HAS_SUBFOLDERS unless ?recursive=true (9.3 contract).
    const opts = folderDeleteOptions(req.query);
    // w3: the folder owner right on the folder — and on every folder a recursive delete removes
    const doomed = opts.recursive ? await folderSubtree(prisma, folder) : [folder];
    if (!doomed.every((d) => canManageFolder(accessOf(f, d.id)))) { refuse(f, res); return; }
    const gone = new Set(doomed.map((d) => d.id));
    if (await reshapesOthers(f, (tree) => tree.filter((x) => !gone.has(x.id)))) { refuse(f, res); return; }
    const refusal = await folderDeleteRefusal(folder, opts, SYSTEM_FOLDER_NAMES, 'refuse');
    if (refusal) { res.status(409).json(refusal); return; }
    // A1: messages of the whole subtree go to Trash through the message store first —
    // the cascade would otherwise remove them without tombstone / modSeq.
    const done = await deleteFolder(folder, opts);
    if (!done.ok) { const fail = folderDeleteFailure(done); res.status(fail.status).json({ error: fail.error }); return; }
    auditWrite(kind, req, f, 'mailbox.foreign.folder.delete', {
      folderId, name: folder.name, movedToTrash: done.moved, live: done.live, folders: done.folders,
    });
    res.json({ ok: true, folders: done.folders, movedToTrash: done.moved });
  });

  r.post('/folders/:folderId/empty', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const { folderId } = req.params as { folderId: string };
    const found = await folderIn(f, folderId, res);
    if (!found) return;
    const { folder } = found;
    if (!canDeleteItem(found.access, false)) { refuse(f, res); return; }
    const mailboxId = f.entry.mailboxId;
    if (folder.name === 'Trash' || folder.name === 'Junk') {
      // tombstones: recoverable for DELETED_ITEM_RETENTION_DAYS (FULL_ACCESS, /recoverable)
      const n = await emptyFolder(mailboxId, folderId);
      auditWrite(kind, req, f, 'mailbox.foreign.folder.empty', { folderId, name: folder.name, expunged: n });
      res.json({ ok: true, deleted: n });
      return;
    }
    const trash = await prisma.folder.findFirst({ where: { mailboxId, name: 'Trash' } });
    if (!trash) { res.status(409).json({ error: 'Papierkorb nicht gefunden' }); return; }
    const n = await emptyFolder(mailboxId, folderId, trash);
    auditWrite(kind, req, f, 'mailbox.foreign.folder.empty', { folderId, name: folder.name, movedToTrash: n });
    res.json({ ok: true, moved: n });
  });

  // ── w3: folder permissions (the "folder owner" right) ─────────────────────
  const permissionFolder = async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return null;
    const found = await folderIn(f, String((req.params as { folderId?: string }).folderId ?? ''), res);
    if (!found) return null;
    if (!canAdministerFolder(found.access)) { res.status(403).json(NO_PERMISSION); return null; }
    return { f, folder: found.folder };
  };
  r.get('/folders/:folderId/permissions', auth, async (req: Request, res: Response) => {
    const hit = await permissionFolder(req, res);
    if (hit) await sendFolderPermissions(res, hit.folder);
  });
  r.put('/folders/:folderId/permissions', auth, async (req: Request, res: Response) => {
    const hit = await permissionFolder(req, res);
    if (!hit) return;
    // w3 review: entries that reach subfolders only with the owner right on all of them
    const authorize = subfolderAuthorizer(await mailboxTree(hit.f), hit.folder.id, hit.f.rights);
    const directory = await webmailGranteeDirectory(hit.f.userId);
    await replaceFolderPermissions(req, res, hit.folder, hit.f.entry.ownerUserId, 'webmail', { directory, authorize });
  });

  // ── Message list + search ─────────────────────────────────────────────────
  r.get('/folders/:folderId/messages', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return;
    const { folderId } = req.params as { folderId: string };
    const { limit, offset } = parsePaging(req.query);
    const found = await folderIn(f, folderId, res);
    if (!found) return;
    if (!canReadFolder(found.access)) { res.status(403).json(NO_ACCESS); return; }
    // Same snooze rule as the own mailbox: hidden in INBOX until the snooze time
    const snoozeFilter = found.folder.name === 'INBOX'
      ? { OR: [{ snoozeUntil: null }, { snoozeUntil: { lte: new Date() } }] }
      : {};
    // conversation view: totalCount / participants only from folders the caller may read
    if (req.query['view'] === 'conversations') {
      const { conversations, total } = await listConversations({
        mailboxId: f.entry.mailboxId, folderId, snoozeFilter: found.folder.name === 'INBOX', query: req.query, limit, offset,
        select: FOREIGN_SUMMARY_SELECT, readable: (id) => canReadFolder(accessOf(f, id)), flat: isHiddenThreadFolder(found.folder),
      });
      res.json({ conversations: conversations.map((c) => ({ ...c, latest: { ...(c['latest'] as object), categories: [] } })), total, limit, offset });
      return;
    }
    const where = { folderId, deletedAt: null, ...snoozeFilter };
    const [messages, total] = await Promise.all([
      prisma.message.findMany({
        where,
        orderBy: messageOrderBy(req.query), // 9.4: ?sort=&dir=
        take: limit,
        skip: offset,
        select: FOREIGN_SUMMARY_SELECT,
      }),
      prisma.message.count({ where }),
    ]);
    res.json({ messages: messages.map((m) => ({ ...withThreadId(m), categories: [] })), total, limit, offset });
  });

  r.get('/search', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return;
    const q = String(req.query['q'] ?? '').trim().slice(0, MAX_QUERY_LENGTH);
    const folderId = req.query['folderId'] ? String(req.query['folderId']) : null;
    const { limit, offset } = parsePaging(req.query);
    const parsed = parseSearchQuery(q);
    const chips = searchChips(parsed);
    const empty = { messages: [], total: 0, limit, offset, chips };
    if (!hasCriteria(parsed)) { res.json(empty); return; }

    // w3: only the folders the caller may read
    const allFolders = (await prisma.folder.findMany({
      where: { mailboxId: f.entry.mailboxId },
      select: { id: true, name: true, displayName: true },
    }) as FolderRef[]).filter((x) => canReadFolder(accessOf(f, x.id)));
    if (folderId && !allFolders.some((x) => x.id === folderId)) { res.status(404).json({ error: 'Folder not found' }); return; }
    const folderIds = resolveFolderScope(parsed, folderId ? [folderId] : allFolders.map((x) => x.id), allFolders);
    if (folderIds.length === 0) { res.json(empty); return; }

    const where: Record<string, unknown> = { folderId: { in: folderIds }, deletedAt: null };
    const conditions = buildSearchConditions(parsed);
    if (conditions.length === 1) Object.assign(where, conditions[0]);
    else if (conditions.length > 1) where['AND'] = conditions;

    const [messages, total] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      prisma.message.findMany({ where: where as any, orderBy: { date: 'desc' }, take: limit, skip: offset, select: FOREIGN_SUMMARY_SELECT }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      prisma.message.count({ where: where as any }),
    ]);
    res.json({ messages: messages.map((m) => ({ ...withThreadId(m), categories: [] })), total, limit, offset, chips });
  });

  // 10.2: suggestions while typing (lib/search-suggest.ts) — exactly the folders
  // /search covers (canReadFolder), never more; the people group adds the caller's
  // OWN contacts (their data, contacts module on), never the mailbox owner's.
  r.get('/search/suggest', auth, suggestRateLimiter.middleware, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return;
    const q = normalizeSuggestQuery(req.query['q']);
    if (!q) { res.json(EMPTY_SUGGESTIONS); return; }
    const folders = (await prisma.folder.findMany({
      where: { mailboxId: f.entry.mailboxId },
      select: { id: true, name: true, displayName: true },
    }) as FolderRef[]).filter((x) => canReadFolder(accessOf(f, x.id)));
    const ownContacts = await isWebmailFeatureEnabled(protocolSubject(req.apiUser!), 'contacts');
    res.json(await loadSuggestions(prisma as unknown as SuggestDb, { q, folders, contactsOwnerId: ownContacts ? f.userId : null }));
  });

  // ── Single messages ───────────────────────────────────────────────────────
  r.get('/messages/:messageId', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return;
    const { messageId } = req.params as { messageId: string };
    const msg = await messageIn(f, await prisma.message.findFirst({
      where: { id: messageId, deletedAt: null, folder: { mailboxId: f.entry.mailboxId } },
      // contentId + inline: the reader resolves cid: images; no internal storage keys
      include: { attachments: { select: { id: true, filename: true, mimeType: true, size: true, contentId: true, inline: true } } },
    }), res);
    if (!msg) return;
    // Opening marks the mail read for everyone with access — only with the edit
    // right on it (READ_ONLY / Reviewer must not change the mailbox).
    if (canEditItem(accessOf(f, msg.folderId), ownItem(f, msg)) && markReadRequested(req.query) && !msg.flags.includes('\\Seen')) {
      await prisma.$transaction((tx) => modifyFlags(tx, [msg.id], (flags) => toggleFlag(flags, '\\Seen', true), { mailboxId: f.entry.mailboxId }));
    }
    await sendMessageDetail(req, res, msg);
  });

  r.get('/messages/:messageId/smime-parts/:index', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return;
    const msg = await messageIn(f, await prisma.message.findFirst({
      where: { id: String(req.params['messageId']), deletedAt: null, folder: { mailboxId: f.entry.mailboxId } },
      include: { attachments: true },
    }), res);
    if (msg) await sendSmimePart(req, res, msg, attachmentPolicyDeps);
  });

  r.get('/messages/:messageId/raw', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return;
    const { messageId } = req.params as { messageId: string };
    // A2: expunged messages (tombstones) only via the FULL_ACCESS /recoverable routes
    const msg = await messageIn(f, await prisma.message.findFirst({
      where: { id: messageId, deletedAt: null, folder: { mailboxId: f.entry.mailboxId } },
      include: { attachments: true },
    }), res);
    if (!msg) return;
    if (req.query['opened'] === '1') { await sendOpenedRaw(req, res, msg, attachmentPolicyDeps); return; }
    try {
      const raw = await loadRawMessage(msg, { persist: false });
      if (await refuseBlockedRaw(req, res, raw, attachmentPolicyDeps)) return;
      res.setHeader('Content-Type', 'message/rfc822');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', contentDisposition('attachment', `${msg.subject || 'message'}.eml`));
      res.send(raw);
    } catch (err) {
      log.warn({ err, messageId }, 'Raw message not readable');
      res.status(503).json({ error: 'Message source temporarily unavailable' });
    }
  });

  r.patch('/messages/:messageId', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const { messageId } = req.params as { messageId: string };
    const parsed = PatchMessageSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
    const msg = await messageIn(f, await prisma.message.findFirst({
      where: { id: messageId, deletedAt: null, folder: { mailboxId: f.entry.mailboxId } },
    }), res);
    if (!msg) return;

    // Applied to the flags read under the mailbox lock (modifyFlags): read / flagged change
    // only their own flag, an explicit `flags` list replaces them all — as the own-mailbox route.
    const { read, flagged } = parsed.data;
    const explicitFlags = parsed.data.flags?.map(canonicalFlag);
    const nextFlags = (current: string[]): string[] => {
      if (explicitFlags) return explicitFlags;
      let next = current;
      if (read !== undefined) next = toggleFlag(next, '\\Seen', read) ?? next;
      if (flagged !== undefined) next = toggleFlag(next, '\\Flagged', flagged) ?? next;
      return next;
    };
    const sameFlags = (a: string[], b: string[]) => a.length === b.length && a.every((fl) => b.includes(fl));
    const flags = nextFlags(msg.flags);

    let target: { id: string; name: string } | null = null;
    if (parsed.data.folderId) {
      target = await prisma.folder.findFirst({ where: { id: parsed.data.folderId, mailboxId: f.entry.mailboxId }, select: { id: true, name: true } });
      if (!target) { res.status(404).json({ error: 'Zielordner nicht gefunden' }); return; }
    }
    const moving = target !== null && target.id !== msg.folderId;
    if (moving && rejectRecoverableTarget(target!.name, res)) return;
    const source = accessOf(f, msg.folderId);
    const own = ownItem(f, msg);
    const flagsChanged = !sameFlags(flags, msg.flags);
    // \Deleted needs the delete right, every other flag the edit right (same rule as IMAP STORE)
    if ((flagsChanged && !mayChangeFlags(source, own, msg.flags, flags))
      || (moving && !(canDeleteItem(source, own) && canCreateItems(accessOf(f, target!.id))))) {
      refuse(f, res);
      return;
    }
    await prisma.$transaction(async (tx) => {
      // recomputed on the current flags; a change the caller may not make (rights re-checked) is skipped
      if (flagsChanged) {
        await modifyFlags(tx, [msg.id], (current) => {
          const next = nextFlags(current);
          return sameFlags(next, current) || !mayChangeFlags(source, own, current, next) ? null : next;
        }, { mailboxId: f.entry.mailboxId });
      }
      if (moving) {
        // a message moved or expunged by a concurrent writer since the read is left alone
        await moveMessages(tx, [msg.id], target!.id, {
          targetMailboxId: f.entry.mailboxId, sourceMailboxId: f.entry.mailboxId,
          where: { deletedAt: null, folderId: msg.folderId },
        });
      }
    });
    if (moving) {
      auditWrite(kind, req, f, 'mailbox.foreign.message.move', { ids: [msg.id], count: 1, fromFolderId: msg.folderId, toFolderId: target!.id });
    }
    res.json({ ok: true });
  });

  r.delete('/messages/:messageId', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const { messageId } = req.params as { messageId: string };
    const msg = await messageIn(f, await prisma.message.findFirst({
      where: { id: messageId, deletedAt: null, folder: { mailboxId: f.entry.mailboxId } },
    }), res);
    if (!msg) return;
    if (!canDeleteItem(accessOf(f, msg.folderId), ownItem(f, msg))) { refuse(f, res); return; }
    const mailboxId = f.entry.mailboxId;
    const trash = await prisma.folder.findFirst({ where: { mailboxId, name: 'Trash' } });
    const expunged = req.query['hard'] === 'true' || !trash || msg.folderId === trash.id;
    if (expunged) {
      // tombstone — recoverable (Recover deleted items, FULL_ACCESS)
      await prisma.$transaction((tx) => expunge(tx, [msg.id], { mailboxId, where: { deletedAt: null, folderId: msg.folderId } }));
    } else {
      await prisma.$transaction((tx) => moveMessages(tx, [msg.id], trash!.id, {
        targetMailboxId: mailboxId, sourceMailboxId: mailboxId, where: { deletedAt: null, folderId: msg.folderId },
      }));
    }
    auditWrite(kind, req, f, 'mailbox.foreign.message.delete', {
      ids: [msg.id], count: 1, fromFolderId: msg.folderId, ...(expunged ? { expunged: 1 } : { movedToTrash: 1 }),
    });
    res.json({ ok: true });
  });

  r.post('/messages/bulk', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const parsed = BulkActionSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
    await bulkAction(req, res, f, parsed.data.ids, parsed.data.action, parsed.data.folderId);
  });

  /** The bulk actions (also the thread actions): same rights, audit and counters for both. */
  async function bulkAction(
    req: Request, res: Response, f: Foreign, ids: string[], action: z.infer<typeof BulkActionSchema>['action'], targetFolderId: string | undefined,
  ): Promise<void> {
    const mailboxId = f.entry.mailboxId;

    // Only messages of THIS mailbox in folders the caller may read — other ids are silently ignored
    const messages = (await prisma.message.findMany({
      where: { id: { in: ids }, deletedAt: null, folder: { mailboxId } },
      select: { id: true, folderId: true, flags: true, createdBy: true },
    })).filter((m) => canReadFolder(accessOf(f, m.folderId)));
    if (!messages.length) { res.status(404).json({ error: 'Keine Nachrichten gefunden' }); return; }
    const found = messages.map((m) => m.id);
    const every = (allowed: (m: (typeof messages)[number]) => boolean): boolean => messages.every(allowed);
    const editable = () => every((m) => canEditItem(accessOf(f, m.folderId), ownItem(f, m)));
    const deletable = () => every((m) => canDeleteItem(accessOf(f, m.folderId), ownItem(f, m)));
    const sysFolder = (name: string) => prisma.folder.findFirst({ where: { mailboxId, name } });
    const moveTo = (targetId: string, list: string[], data?: { spamScore?: number }) =>
      prisma.$transaction((tx) => moveMessages(tx, list, targetId, {
        targetMailboxId: mailboxId, sourceMailboxId: mailboxId, where: { deletedAt: null }, ...(data ? { data } : {}),
      }));
    // flags re-read under the mailbox lock: a concurrent change to other flags is kept
    const toggle = (flag: string, on: boolean) => prisma.$transaction((tx) => modifyFlags(tx, found, (flags) => toggleFlag(flags, flag, on), { mailboxId }));

    switch (action) {
      case 'read': case 'unread': case 'flag': case 'unflag': case 'pin': case 'unpin': {
        if (!editable()) { refuse(f, res); return; }
        if (action === 'read' || action === 'unread') await toggle('\\Seen', action === 'read');
        else if (action === 'flag' || action === 'unflag') await toggle('\\Flagged', action === 'flag');
        else await prisma.$transaction((tx) => touchMessages(tx, found, { pinnedAt: action === 'pin' ? new Date() : null }, { mailboxId }));
        break;
      }
      case 'move': {
        if (!targetFolderId) { res.status(400).json({ error: 'folderId erforderlich' }); return; }
        const target = await prisma.folder.findFirst({ where: { id: targetFolderId, mailboxId } });
        if (!target) { res.status(404).json({ error: 'Zielordner nicht gefunden' }); return; }
        if (rejectRecoverableTarget(target.name, res)) return;
        if (!deletable() || !canCreateItems(accessOf(f, target.id))) { refuse(f, res); return; }
        await moveTo(target.id, found);
        auditWrite(kind, req, f, 'mailbox.foreign.message.move', { ids: found, count: found.length, toFolderId: target.id, bulk: true });
        break;
      }
      case 'archive': case 'spam': case 'notSpam': {
        const name = action === 'archive' ? 'Archive' : action === 'spam' ? 'Junk' : 'INBOX';
        const target = await sysFolder(name);
        if (!target) { res.status(404).json({ error: `Ordner ${name} nicht gefunden` }); return; }
        if (!deletable() || !canCreateItems(accessOf(f, target.id))) { refuse(f, res); return; }
        // Junk handling of a foreign mailbox is a plain move — the personal
        // sender block list and Bayes learning belong to the caller's own mailbox.
        await moveTo(target.id, found, action === 'notSpam' ? { spamScore: 0 } : undefined);
        auditWrite(kind, req, f, 'mailbox.foreign.message.move', { ids: found, count: found.length, toFolderId: target.id, bulk: true, action });
        break;
      }
      case 'delete': {
        if (!deletable()) { refuse(f, res); return; }
        const trash = await sysFolder('Trash');
        const inTrash = messages.filter((m) => m.folderId === trash?.id).map((m) => m.id);
        const rest = messages.filter((m) => m.folderId !== trash?.id).map((m) => m.id);
        if (inTrash.length || !trash) {
          const gone = trash ? inTrash : found;
          await prisma.$transaction((tx) => expunge(tx, gone, { mailboxId, where: { deletedAt: null } }));
        }
        if (rest.length && trash) await moveTo(trash.id, rest);
        auditWrite(kind, req, f, 'mailbox.foreign.message.delete', {
          ids: found, count: found.length, bulk: true,
          expunged: trash ? inTrash.length : found.length, movedToTrash: trash ? rest.length : 0,
        });
        break;
      }
    }
    res.json({ ok: true, affected: found.length });
  }

  // ── Conversation view: a whole thread (lib/conversations.ts) ──────────────
  r.get('/threads/:threadId', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'read');
    if (!f) return;
    const { threadId } = req.params as { threadId: string };
    // only folders the caller may read: a thread elsewhere in the mailbox is a 404 (no oracle)
    const messages = await loadThread(f.entry.mailboxId, threadId, FOREIGN_SUMMARY_SELECT, (id) => canReadFolder(accessOf(f, id)));
    if (!messages.length) { res.status(404).json({ error: 'Verlauf nicht gefunden' }); return; }
    res.json({ messages: messages.map((m) => ({ ...m, categories: [] })) });
  });

  r.post('/threads/:threadId/actions', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const { threadId } = req.params as { threadId: string };
    const parsed = ThreadActionSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
    const found = await folderIn(f, parsed.data.folderId, res);
    if (!found) return;
    const ids = canReadFolder(found.access) ? await threadIdsInFolder(found.folder.id, threadId) : [];
    if (!ids.length) { res.status(404).json({ error: 'Keine Nachrichten gefunden' }); return; }
    await bulkAction(req, res, f, ids, parsed.data.action, parsed.data.targetFolderId);
  });

  // 10.10: webmail drag & drop between this mailbox and the caller's own. Moving out
  // of a folder needs its delete right, moving in the create right of the target
  // folder (the own side: owner, everything); the target's hard quota applies like
  // IMAP COPY/MOVE. Folder counters of both mailboxes follow from the change scope.
  r.post('/messages/transfer', auth, async (req: Request, res: Response) => {
    const f = await resolve(kind, req, res, 'write');
    if (!f) return;
    const parsed = TransferSchema.safeParse(req.body ?? {});
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request' }); return; }
    const { ids, direction, folderId } = parsed.data;
    const own = await prisma.mailbox.findFirst({ where: { userId: f.userId }, select: { id: true } });
    if (!own) { res.status(404).json({ error: 'Eigenes Postfach nicht gefunden' }); return; }
    const into = direction === 'in';
    const sourceMailboxId = into ? own.id : f.entry.mailboxId;
    const targetMailboxId = into ? f.entry.mailboxId : own.id;

    const target = await prisma.folder.findFirst({ where: { id: folderId, mailboxId: targetMailboxId }, select: { id: true, name: true } });
    const targetAccess = target && into ? accessOf(f, target.id) : null;
    if (!target || (targetAccess && !canSeeFolder(targetAccess) && !canReadFolder(targetAccess))) {
      res.status(404).json({ error: 'Zielordner nicht gefunden' }); return;
    }
    if (targetAccess && !canCreateItems(targetAccess)) { refuse(f, res); return; }
    if (rejectRecoverableTarget(target.name, res)) return;
    // Other ids (other mailboxes, unreadable folders, already in the target) are silently ignored
    const messages = (await prisma.message.findMany({
      where: { id: { in: ids }, deletedAt: null, folder: { mailboxId: sourceMailboxId }, NOT: { folderId: target.id } },
      select: { id: true, folderId: true, createdBy: true, rawSize: true },
    })).filter((m) => into || canReadFolder(accessOf(f, m.folderId)));
    if (!messages.length) { res.status(404).json({ error: 'Keine Nachrichten gefunden' }); return; }
    if (!into && !messages.every((m) => canDeleteItem(accessOf(f, m.folderId), ownItem(f, m)))) { refuse(f, res); return; }
    if (await isMailboxWriteBlocked(targetMailboxId, messages.reduce((n, m) => n + (m.rawSize ?? 0), 0))) {
      res.status(507).json({ error: OVER_QUOTA_MESSAGE, code: 'OVER_QUOTA' }); return;
    }
    // Per source folder: only rows still live in the folder whose rights were checked move
    // (a concurrent move / expunge wins).
    const byFolder = new Map<string, string[]>();
    for (const m of messages) byFolder.set(m.folderId, [...(byFolder.get(m.folderId) ?? []), m.id]);
    const moved = await prisma.$transaction(async (tx) => {
      const done: string[] = [];
      for (const [sourceFolderId, list] of byFolder) {
        const { mapping } = await moveMessages(tx, list, target.id, {
          targetMailboxId, sourceMailboxId, where: { deletedAt: null, folderId: sourceFolderId },
          // a mail moved into the foreign mailbox is the caller's own item there (like IMAP MOVE)
          ...(into ? { data: { createdBy: f.userId } } : {}),
        });
        done.push(...mapping.map((m) => m.id));
      }
      return done;
    });
    if (!moved.length) { res.status(404).json({ error: 'Keine Nachrichten gefunden' }); return; }
    auditWrite(kind, req, f, 'mailbox.foreign.message.move', {
      ids: moved, count: moved.length, direction, toFolderId: target.id, ownMailboxId: own.id,
    });
    res.json({ ok: true, affected: moved.length });
  });

  return r;
}

/** /api/v1/mail/shared-mailboxes/:id/… (SharedMailbox id). */
export const sharedMailboxContentRouter: RouterType = createForeignMailboxRouter('shared');
/** /api/v1/mail/delegated-mailboxes/:id/… (Mailbox id). */
export const delegatedMailboxContentRouter: RouterType = createForeignMailboxRouter('delegated');
