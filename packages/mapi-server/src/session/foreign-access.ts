/**
 * Access to shared and delegated mailboxes in open MAPI sessions (9.5 review):
 * a revoked Shared Mailbox permission or delegation — the admin API publishes
 * `permission-change` for the grantee — or a deactivated / deleted owner ends
 * the session's logon to that mailbox at once: its objects (folders, tables,
 * messages, synchronization contexts) are released and its notifications
 * dropped, so the next ROP on them fails and no further change of the mailbox
 * reaches the session. A permission that became read-only applies to the
 * next write. When the access cannot be read the logon ends as well (it can
 * log on again).
 *
 * 10.12.1: the event is not the only path. An Execute of a session with a
 * foreign logon checks the access again when the last check is older than
 * FOREIGN_RECHECK_MS (the IMAP access cache lifetime), so a lost event ends
 * the access at the latest 30 s later. RopLogon compares accessGeneration()
 * before and after its lookups: an event in between makes it check again.
 */
import { createLogger, onAuthInvalidation, type AuthInvalidationEvent } from '@coremail/core';
import type { MapiSession } from './session.js';
import type { SessionRegistry } from './registry.js';
import type { MailStore } from '../store/types.js';

const log = createLogger('mapi:foreign-access');

/** How long a foreign logon's access check stays valid without an event (as the IMAP access cache). */
export const FOREIGN_RECHECK_MS = 30_000;

/**
 * Bumped by every auth invalidation event. Process-wide, not per session: an
 * event that names the owner cannot find a session whose logon to that owner
 * is still being set up.
 */
let generation = 0;
export const accessGeneration = (): number => generation;

/** Re-checks every shared / delegated logon of a session; returns the logons ended. */
export async function revalidateForeignLogons(session: MapiSession, store: MailStore): Promise<number> {
  let ended = 0;
  for (const logon of [...session.logons.values()]) {
    if (logon.mailbox.kind === 'own') continue;
    const current = await store.foreignAccess(session.user, logon.mailbox).catch((err: unknown) => {
      log.warn({ err, userId: session.user.userId }, 'Mailbox access not readable — the logon ends');
      return null;
    });
    // 10.12.1: the logon id may have been released and reused while the check ran — act only on the logon checked
    if (session.logons.get(logon.logonId) !== logon) continue;
    if (!current) {
      session.dropLogon(logon.logonId);
      ended++;
      log.info({ userId: session.user.userId, mailboxId: logon.mailbox.mailboxId }, 'MAPI logon ended: mailbox access revoked');
    } else if (current.readOnly !== logon.mailbox.readOnly) {
      logon.mailbox = { ...logon.mailbox, readOnly: current.readOnly };
    }
  }
  return ended;
}

/** The sessions an event of `userId` concerns: the user's own, and logons to that user's mailbox. */
export function sessionsConcerned(sessions: readonly MapiSession[], userId: string): MapiSession[] {
  return sessions.filter((s) => s.user.userId === userId
    || [...s.logons.values()].some((l) => l.mailbox.kind !== 'own' && l.mailbox.directoryId === userId));
}

/** Before an Execute: re-checks the foreign logons when the last check is older than FOREIGN_RECHECK_MS. */
export async function revalidateIfDue(session: MapiSession, store: MailStore, now = Date.now()): Promise<number> {
  if (now - session.foreignCheckedAt < FOREIGN_RECHECK_MS) return 0;
  if (![...session.logons.values()].some((l) => l.mailbox.kind !== 'own')) return 0;
  session.foreignCheckedAt = now;
  return revalidateForeignLogons(session, store);
}

export async function applyForeignAccessChange(event: AuthInvalidationEvent, deps: { sessions: SessionRegistry; store: MailStore }): Promise<number> {
  generation++; // first, before any await: a RopLogon in flight sees it
  let ended = 0;
  for (const session of sessionsConcerned(deps.sessions.sessionsOf('emsmdb'), event.userId)) {
    session.foreignCheckedAt = Date.now();
    ended += await revalidateForeignLogons(session, deps.store);
  }
  return ended;
}

/** Subscribes to the auth invalidation bus (local and remote events). Returns an unregister function. */
export function startForeignAccessWatcher(deps: { sessions: SessionRegistry; store: MailStore }): () => void {
  return onAuthInvalidation((event) => { void applyForeignAccessChange(event, deps); });
}
