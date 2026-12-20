/**
 * 10.23: share endpoints of task lists and notebooks (docs/tasks.md, docs/notes.md), one
 * implementation mounted on both routers:
 *
 *   GET    /:id/shares              owner → [{ id, user: { id, name, email }, permission, createdAt }]
 *   POST   /:id/shares              owner { email, permission: READ|WRITE } → 201 share (200 when the
 *                                   grantee had one: new permission)
 *   PATCH  /:id/shares/:shareId     owner { permission } → share
 *   DELETE /:id/shares/:shareId     owner → { ok }
 *   DELETE /:id/shares/me           a grantee leaves → { ok }
 *
 * Unknown lists / notebooks, ones of other users and shares of others answer 404. A grantee is
 * resolved like a folder-permission grantee (storage folder-grantees.ts: the active users of the
 * caller's own domain shown in the address list) — unknown, hidden, deactivated, other domain
 * and the caller itself all get the same 400 SHARE_GRANTEE_INVALID (no address oracle).
 * A new share mails the grantee (inbox notification, at most once per collection and grantee in
 * 10 minutes — lib/notify-throttle.ts); every change is audited and announced to
 * the owner and all grantees (the removed one included).
 */
import type { Router, Request, Response } from 'express';
import { z } from 'zod';
import {
  prisma, getProductName, listShares, upsertShare, findShare, findOwnShare, updateSharePermission, removeShare,
  resolvableGrantees, webmailGranteeDirectory, sharePeople, taskListAudience, notebookAudience,
  ShareRuleError, type GranteeDb, type ShareKind, type ShareRow, type SharePerson,
} from '@coremail/storage';
import { audit, auditContext } from './audit.js';
import { notifyUserInbox } from './internal-notify.js';
import { announceToOthers } from './realtime.js';
import { firstNotice } from './notify-throttle.js';

export interface ShareTarget { id: string; name: string; userId: string }

export interface ShareRoutesConfig {
  kind: ShareKind;
  /** The list / notebook by id (any owner), or null. */
  find(id: string): Promise<ShareTarget | null>;
  event: 'tasks' | 'notes';
  /** Audit prefix: `tasks.list.share` / `notes.notebook.share`. */
  auditPrefix: string;
  targetType: string;
  /** German notification: the object ("die Liste", "das Notizbuch") and where it shows up. */
  noun: string;
  place: string;
}

const PermissionSchema = z.enum(['READ', 'WRITE']);
const CreateSchema = z.object({ email: z.string().trim().min(1).max(320), permission: PermissionSchema });
const PatchSchema = z.object({ permission: PermissionSchema });

const INVALID_GRANTEE = { error: 'Diese Person kann nicht hinzugefügt werden', code: 'SHARE_GRANTEE_INVALID' } as const;

/** The share as JSON. */
const shareJson = (s: ShareRow, user: SharePerson) => ({ id: s.id, user, permission: s.permission, createdAt: s.createdAt });

export function mountShareRoutes(router: Router, cfg: ShareRoutesConfig): void {
  const audience = (id: string) => (cfg.kind === 'taskList' ? taskListAudience([id]) : notebookAudience([id]));
  const announce = async (actorId: string, id: string, extra: string[] = []) =>
    announceToOthers(actorId, [...await audience(id), ...extra], { type: cfg.event, action: 'update' });

  /** The caller's own list / notebook, or null (404). */
  const owned = async (req: Request): Promise<ShareTarget | null> => {
    const t = await cfg.find((req.params as { id: string }).id);
    return t && t.userId === req.apiUser!.userId ? t : null;
  };
  const notFound = (res: Response) => res.status(404).json({ error: 'Not found' });
  const logAudit = (req: Request, t: ShareTarget, action: string, changes: Record<string, unknown>) => audit({
    actorId: req.apiUser!.userId, actorEmail: req.apiUser!.email, action: `${cfg.auditPrefix}.${action}`,
    targetType: cfg.targetType, targetId: t.id, targetName: t.name, changes, ...auditContext(req),
  });

  router.get('/:id/shares', async (req: Request, res: Response) => {
    const t = await owned(req);
    if (!t) { notFound(res); return; }
    res.json(await listShares(cfg.kind, t.id));
  });

  router.post('/:id/shares', async (req: Request, res: Response) => {
    const parsed = CreateSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
    const t = await owned(req);
    if (!t) { notFound(res); return; }
    const userId = req.apiUser!.userId;
    const db = prisma as unknown as GranteeDb;
    const email = parsed.data.email.toLowerCase();
    const found = await resolvableGrantees(db, { emails: [email], ids: [] }, await webmailGranteeDirectory(db, userId), []);
    const granteeId = found.byEmail.get(email);
    if (!granteeId || granteeId === userId) { res.status(400).json(INVALID_GRANTEE); return; }
    let result;
    try {
      result = await upsertShare(cfg.kind, userId, t.id, granteeId, parsed.data.permission);
    } catch (err) {
      if (!(err instanceof ShareRuleError)) throw err;
      res.status(err.code === 'TOO_MANY_SHARES' ? 409 : 400).json(err.code === 'SHARE_GRANTEE_INVALID' ? INVALID_GRANTEE : { error: err.message, code: err.code });
      return;
    }
    const people = await sharePeople([granteeId, userId]);
    const grantee = people.get(granteeId)!;
    logAudit(req, t, result.created ? 'create' : 'update', { granteeId, granteeEmail: grantee.email, permission: parsed.data.permission });
    await announce(userId, t.id);
    // a new share mails the grantee — once per (collection, grantee) in 10 minutes, after the answer
    if (result.created) void (async () => {
      if (!(await firstNotice(`share:${cfg.kind}:${t.id}:${granteeId}`))) return;
      const actor = people.get(userId)?.name ?? req.apiUser!.email;
      const product = await getProductName();
      const perm = parsed.data.permission === 'WRITE' ? 'Bearbeiten' : 'Lesen';
      void notifyUserInbox({
        recipientUserId: granteeId,
        fromName: actor,
        fromAddr: req.apiUser!.email,
        subject: `${actor} hat ${cfg.noun} „${t.name}“ mit Ihnen geteilt`,
        bodyText: `Hallo,\n\n${actor} hat ${cfg.noun} „${t.name}“ mit Ihnen geteilt.\n\nBerechtigung: ${perm}\n\n`
          + `Sie finden es ab sofort in ${product} unter ${cfg.place} im Bereich „Mit mir geteilt“.\n\n— ${product}`,
      });
    })().catch(() => undefined); // notifyUserInbox never throws; the product name lookup may
    res.status(result.created ? 201 : 200).json(shareJson(result.share, grantee));
  });

  router.patch('/:id/shares/:shareId', async (req: Request, res: Response) => {
    const parsed = PatchSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Invalid request', details: parsed.error.issues }); return; }
    const t = await owned(req);
    if (!t) { notFound(res); return; }
    const { shareId } = req.params as { shareId: string };
    const before = await findShare(cfg.kind, t.id, shareId);
    const updated = before ? await updateSharePermission(cfg.kind, t.id, shareId, parsed.data.permission) : null;
    if (!before || !updated) { notFound(res); return; }
    const grantee = (await sharePeople([updated.granteeId])).get(updated.granteeId);
    if (!grantee) { notFound(res); return; }
    logAudit(req, t, 'update', { shareId, granteeEmail: grantee.email, oldPermission: before.permission, newPermission: updated.permission });
    await announce(req.apiUser!.userId, t.id);
    res.json(shareJson(updated, grantee));
  });

  router.delete('/:id/shares/:shareId', async (req: Request, res: Response) => {
    const { id, shareId } = req.params as { id: string; shareId: string };
    const userId = req.apiUser!.userId;
    const t = await cfg.find(id);
    if (!t) { notFound(res); return; }
    const leaving = shareId === 'me';
    const share = leaving ? await findOwnShare(cfg.kind, t.id, userId)
      : t.userId === userId ? await findShare(cfg.kind, t.id, shareId) : null;
    if (!share) { notFound(res); return; }
    const before = await audience(t.id); // the removed grantee hears it too
    if (!(await removeShare(cfg.kind, t.id, share.id))) { notFound(res); return; }
    const grantee = (await sharePeople([share.granteeId])).get(share.granteeId);
    logAudit(req, t, leaving ? 'leave' : 'delete', { shareId: share.id, granteeEmail: grantee?.email ?? null, permission: share.permission });
    announceToOthers(userId, before, { type: cfg.event, action: 'update' });
    res.json({ ok: true });
  });
}
