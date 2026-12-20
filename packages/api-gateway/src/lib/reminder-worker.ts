/**
 * 10.19 server reminders (docs/tasks.md): every 30 s one api-gateway process (Redis lock
 * `reminders:worker:lock`, like the storage cleaner) fires the due reminders of tasks and
 * flagged mails of the user's own mailbox — with or without an open webmail tab:
 *
 *  - realtime user event `reminder` (@coremail/core/realtime; webmail toast + bell panel),
 *  - Web Push to the user's devices subscribed to `calendar.reminder` (generic text unless
 *    the device opted into previews, like new-mail pushes),
 *  - tasks with "by email": a reminder mail from and to the user's own address through the
 *    `smtp-outbound` queue.
 *
 * Every reminder is claimed with a conditional update first (storage claimTaskReminder /
 * claimFlagReminder): it fires once across processes and restarts, delivery is at most once.
 * Reminders more than 24 h overdue (server down, first start after the upgrade) and those
 * of deactivated users are marked fired without notifying. Calendar event reminders stay
 * with the webmail (VALARM inside the event's iCalendar data, one per occurrence of a series).
 */
import { createLogger, getRedisClient, publishUserEvent, type ReminderFired } from '@coremail/core';
import { prisma, buildCrlfMime, claimFlagReminder, claimTaskReminder } from '@coremail/storage';
import { mailDeepLink } from './mail-notification.js';
import type { PushPayload } from './push.js';

const log = createLogger('reminders');

export const REMINDER_INTERVAL_MS = 30_000;
export const REMINDER_LOCK_KEY = 'reminders:worker:lock';
/**
 * First start of the worker (ms, set once with NX, no expiry): reminders due before it were
 * already handled by the webmail before 10.19, so they are marked fired without notifying —
 * no second toast, push or mail right after the upgrade.
 */
export const REMINDER_SINCE_KEY = 'reminders:worker:since';
/** Older reminders are marked fired without a notification (no burst after downtime / the upgrade). */
export const REMINDER_CATCH_UP_MS = 24 * 60 * 60_000;
export const REMINDER_BATCH = 100;
/** Batches per kind and run: a large backlog (first start) is worked off over a few runs. */
const MAX_BATCHES = 10;
export const REMINDER_PUSH_TOPIC = 'calendar.reminder';

export interface ReminderUser { id: string; email: string; displayName: string }

export interface ReminderDeps {
  publish(userId: string, reminder: ReminderFired): Promise<void>;
  /** `url`: webmail path the notification opens. */
  push(userId: string, reminder: ReminderFired, url: string): Promise<void>;
  /** Only for tasks with "by email". */
  mail(user: ReminderUser, reminder: ReminderFired): Promise<void>;
}

export interface ReminderRunResult { fired: number; skipped: number; mails: number }

async function deliver(
  deps: ReminderDeps, user: ReminderUser, reminder: ReminderFired, url: string, byMail: boolean, result: ReminderRunResult,
): Promise<void> {
  result.fired++;
  // each channel on its own: the reminder is already claimed, a failing one must not cost the others
  try { await deps.publish(user.id, reminder); } catch (err) { log.warn({ err, userId: user.id }, 'reminder event not published'); }
  try { await deps.push(user.id, reminder, url); } catch (err) { log.warn({ err, userId: user.id }, 'reminder push failed'); }
  if (!byMail) return;
  try {
    await deps.mail(user, reminder);
    result.mails++;
  } catch (err) {
    log.warn({ err, userId: user.id }, 'reminder mail not queued');
  }
}

/** Active users of a batch (deactivated / deleted users get no notification). */
async function activeUsers(ids: Array<string | null | undefined>): Promise<Map<string, ReminderUser>> {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  if (wanted.length === 0) return new Map();
  const rows = await prisma.user.findMany({ where: { id: { in: wanted }, active: true }, select: { id: true, email: true, displayName: true } });
  return new Map(rows.map((u) => [u.id, u]));
}

/** One run: fire every due reminder (claimed one by one). Exported for tests. */
export async function runReminderTick(deps: ReminderDeps, now = new Date(), sinceMs = 0): Promise<ReminderRunResult> {
  const result: ReminderRunResult = { fired: 0, skipped: 0, mails: 0 };
  const staleBefore = Math.max(now.getTime() - REMINDER_CATCH_UP_MS, sinceMs);

  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    const tasks = await prisma.task.findMany({
      where: { reminderFiredAt: null, reminder: { lte: now }, status: { not: 'COMPLETED' } },
      select: { id: true, userId: true, subject: true, reminder: true, dueDate: true, reminderByMail: true, updatedAt: true },
      orderBy: { reminder: 'asc' },
      take: REMINDER_BATCH,
    });
    const users = await activeUsers(tasks.map((t) => t.userId));
    for (const t of tasks) {
      if (!t.reminder || !(await claimTaskReminder(t, now))) continue;
      const user = users.get(t.userId);
      if (!user || t.reminder.getTime() < staleBefore) { result.skipped++; continue; }
      const reminder: ReminderFired = {
        kind: 'task', id: t.id, title: t.subject, remindAt: t.reminder.toISOString(), dueAt: t.dueDate?.toISOString() ?? null,
      };
      await deliver(deps, user, reminder, '/tasks', t.reminderByMail, result);
    }
    if (tasks.length < REMINDER_BATCH) break;
  }

  for (let batch = 0; batch < MAX_BATCHES; batch++) {
    // own mailboxes only: a shared mailbox has no single user to remind
    const mails = await prisma.message.findMany({
      where: {
        flagStatus: 'flagged', flagReminderFiredAt: null, flagReminderAt: { lte: now }, deletedAt: null,
        folder: { mailbox: { userId: { not: null } } },
      },
      select: { id: true, subject: true, folderId: true, flagReminderAt: true, flagDueAt: true, folder: { select: { mailbox: { select: { userId: true } } } } },
      orderBy: { flagReminderAt: 'asc' },
      take: REMINDER_BATCH,
    });
    const users = await activeUsers(mails.map((m) => m.folder.mailbox.userId));
    for (const m of mails) {
      if (!m.flagReminderAt || !(await claimFlagReminder(prisma, m.id, now))) continue;
      const user = users.get(m.folder.mailbox.userId ?? '');
      if (!user || m.flagReminderAt.getTime() < staleBefore) { result.skipped++; continue; }
      const reminder: ReminderFired = {
        kind: 'mail', id: m.id, title: m.subject, remindAt: m.flagReminderAt.toISOString(), dueAt: m.flagDueAt?.toISOString() ?? null,
      };
      await deliver(deps, user, reminder, mailDeepLink({ folderId: m.folderId, messageId: m.id }), false, result);
    }
    if (mails.length < REMINDER_BATCH) break;
  }
  return result;
}

const MAX_TEXT = 120;
const clip = (s: string): string => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);

/** Push notification of a reminder (pure): generic unless the device opted into previews. */
export function reminderNotification(reminder: ReminderFired, url: string, opts: { preview: boolean; productName: string }): PushPayload {
  const base = { tag: `reminder-${reminder.kind}-${reminder.id}`, url, data: { kind: 'reminder' } };
  if (!opts.preview) return { ...base, title: opts.productName, body: 'Erinnerung' };
  return { ...base, title: 'Erinnerung', body: clip(reminder.title.trim() || (reminder.kind === 'task' ? '(Ohne Titel)' : '(Kein Betreff)')) };
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Subject + text of a task reminder mail in the user's webmail language (de, else en). */
export function reminderMailText(title: string, language: string): { subject: string; text: string; html: string } {
  const t = title.replace(/[\r\n]+/g, ' ').trim();
  const de = language === 'de';
  const subject = `${de ? 'Erinnerung' : 'Reminder'}: ${t}`;
  const line = (s: string) => (de ? `Ihre Aufgabe „${s}“ hat die gesetzte Erinnerungszeit erreicht.` : `Your task “${s}” has reached its reminder time.`);
  return { subject, text: line(t), html: `<p>${line(`<strong>${escapeHtml(t)}</strong>`)}</p>` };
}

/** The production delivery: SSE hub (realtime), Web Push, smtp-outbound. */
export const productionReminderDeps: ReminderDeps = {
  publish: (userId, reminder) => publishUserEvent(userId, { type: 'reminder', reminder }),
  async push(userId, reminder, url) {
    const [{ sendPushToUser }, { currentBranding }] = await Promise.all([import('./push.js'), import('./branding/state.js')]);
    const { productName } = await currentBranding();
    await sendPushToUser(userId, REMINDER_PUSH_TOPIC, (sub) => reminderNotification(reminder, url, { preview: sub.showPreview, productName }));
  },
  async mail(user, reminder) {
    const [{ readPreferences }, { getOutboundQueue }, { getOutboundJobOptions }] = await Promise.all([
      import('./user-preferences.js'), import('../routes/mail.js'), import('@coremail/storage/queue-options'),
    ]);
    const settings = await prisma.userSettings.findUnique({ where: { userId: user.id }, select: { preferences: true } });
    const { subject, text, html } = reminderMailText(reminder.title, readPreferences(settings?.preferences ?? {}).regional.language);
    const raw = await buildCrlfMime({
      from: { name: user.displayName, address: user.email }, to: user.email, subject, text, html,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    await getOutboundQueue().add('send', {
      messageId: `reminder-${reminder.kind}-${reminder.id}-${Date.parse(reminder.remindAt)}`,
      from: user.email,
      to: [user.email],
      rawMessage: raw.toString('base64'),
    }, await getOutboundJobOptions());
  },
};

let timer: NodeJS.Timeout | null = null;

/** Starts the reminder worker (every 30 s, one process at a time). Idempotent; returns a stop function. */
export function startReminderWorker(deps: ReminderDeps = productionReminderDeps): () => void {
  if (timer) return () => undefined;
  let running = false;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    void (async () => {
      // the claims make firing exactly-once anyway; the lock only spares duplicate scans
      if ((await getRedisClient().set(REMINDER_LOCK_KEY, '1', 'PX', REMINDER_INTERVAL_MS - 5_000, 'NX')) !== 'OK') return;
      const redis = getRedisClient();
      await redis.set(REMINDER_SINCE_KEY, String(Date.now()), 'NX');
      const since = Number(await redis.get(REMINDER_SINCE_KEY)) || 0;
      const r = await runReminderTick(deps, new Date(), since);
      if (r.fired || r.skipped) log.info(r, 'reminders fired');
    })().catch((err: unknown) => log.warn({ err }, 'reminder run failed')).finally(() => { running = false; });
  }, REMINDER_INTERVAL_MS);
  timer.unref();
  return () => { if (timer) clearInterval(timer); timer = null; };
}
