/**
 * 10.13.0: audit of what an account owner does to their own mailbox and sign-in
 * factors — the counterpart of the mailbox access audit (mailbox.foreign.*):
 *
 *   mailbox.owner.rule.create|update|delete   inbox rules that forward/redirect
 *   mailbox.owner.delete-permanent            empty Trash/Junk, hard delete
 *   mailbox.owner.purge                       "Recover deleted items" purge
 *   user.app-password.create|revoke
 *   user.mfa.totp.enable|disable, user.mfa.backup-codes.generate
 *
 * Actor = the user, target = their own mailbox (targetType `mailbox`, targetId =
 * Mailbox id, like the foreign rows — so domain-scoped admins see them).
 * `changes` is a small summary (counts, folder names, forward addresses, the app
 * password's name) — never message content, passwords, hashes or secrets.
 *
 * Credential events (`user.*`) are always written, like the shared auth audit;
 * `mailbox.owner.*` follows ServerSettings.auditLogEnabled. Every written row is
 * also handed to the log forwarder (category `audit`). Never throws.
 * Passkey/security-key registration and removal are audited by the auth code
 * (`passkey.*`) and are not repeated here.
 */
import { createLogger } from '@coremail/core';
import { prisma } from './prisma/index.js';
import { emitLogEvent } from './log-forwarding/index.js';

const log = createLogger('storage:owner-audit');

export type OwnerAuditAction =
  | 'mailbox.owner.rule.create'
  | 'mailbox.owner.rule.update'
  | 'mailbox.owner.rule.delete'
  | 'mailbox.owner.delete-permanent'
  | 'mailbox.owner.purge'
  | 'user.app-password.create'
  | 'user.app-password.revoke'
  | 'user.mfa.totp.enable'
  | 'user.mfa.totp.disable'
  | 'user.mfa.backup-codes.generate';

export interface OwnerActionEvent {
  userId: string;
  action: OwnerAuditAction;
  /** Small summary — never message content or secrets. */
  changes?: Record<string, unknown>;
  ipAddress?: string | undefined;
  userAgent?: string | undefined;
}

/** Pure: credential events ignore the audit-log toggle. */
export function isAlwaysWrittenOwnerAction(action: OwnerAuditAction): boolean {
  return action.startsWith('user.');
}

type RuleAction = { type?: unknown; address?: unknown };

/** Pure: the forward/redirect targets of a rule's actions (`redirect:a@b`). */
export function ruleForwardTargets(actions: unknown): string[] {
  if (!Array.isArray(actions)) return [];
  return (actions as RuleAction[])
    .filter((a) => (a?.type === 'forward' || a?.type === 'redirect') && typeof a.address === 'string')
    .map((a) => `${String(a.type)}:${String(a.address)}`);
}

/** Pure: the audit summary of a rule (name, enabled, counts, forward targets — no condition values). */
export function ruleAuditSummary(rule: { name?: unknown; enabled?: unknown; conditions?: unknown; exceptions?: unknown; actions?: unknown }): Record<string, unknown> {
  return {
    ...(typeof rule.name === 'string' ? { name: rule.name } : {}),
    ...(typeof rule.enabled === 'boolean' ? { enabled: rule.enabled } : {}),
    conditions: Array.isArray(rule.conditions) ? rule.conditions.length : 0,
    exceptions: Array.isArray(rule.exceptions) ? rule.exceptions.length : 0,
    actions: Array.isArray(rule.actions) ? (rule.actions as RuleAction[]).map((a) => String(a?.type)) : [],
    forwardTo: ruleForwardTargets(rule.actions),
  };
}

export interface OwnerAuditRow {
  actorId: string;
  actorEmail?: string;
  action: OwnerAuditAction;
  targetType: string;
  targetId: string;
  targetName?: string;
  ipAddress?: string;
  userAgent?: string;
  changes: Record<string, unknown>;
  success: true;
}

/** Pure: the AuditLog row of an event, given the owner's address and mailbox. */
export function ownerAuditRow(e: OwnerActionEvent, owner: { email?: string | null; mailboxId?: string | null }): OwnerAuditRow {
  return {
    actorId: e.userId,
    ...(owner.email ? { actorEmail: owner.email, targetName: owner.email } : {}),
    action: e.action,
    // accounts without a mailbox row (rare) are targeted as the user
    targetType: owner.mailboxId ? 'mailbox' : 'user',
    targetId: owner.mailboxId ?? e.userId,
    ...(e.ipAddress ? { ipAddress: e.ipAddress } : {}),
    ...(e.userAgent ? { userAgent: e.userAgent } : {}),
    changes: { ...(e.changes ?? {}), ...(owner.mailboxId ? { mailboxId: owner.mailboxId } : {}) },
    success: true,
  };
}

export interface OwnerAuditDeps {
  auditEnabled(): Promise<boolean>;
  owner(userId: string): Promise<{ email?: string | null; mailboxId?: string | null }>;
  write(row: OwnerAuditRow): Promise<unknown>;
}

const TOGGLE_TTL_MS = 60_000;
let toggleCache: { enabled: boolean; at: number } | null = null;

/** Drops the cached audit toggle (after a settings save, tests). */
export function invalidateOwnerAuditSettings(): void {
  toggleCache = null;
}

const defaultDeps: OwnerAuditDeps = {
  auditEnabled: async () => {
    const now = Date.now();
    if (toggleCache && now - toggleCache.at < TOGGLE_TTL_MS) return toggleCache.enabled;
    try {
      const s = await prisma.serverSettings.findUnique({ where: { id: 'singleton' }, select: { auditLogEnabled: true } });
      toggleCache = { enabled: s?.auditLogEnabled ?? true, at: now };
      return toggleCache.enabled;
    } catch {
      return true; // fail-safe: keep auditing
    }
  },
  owner: async (userId) => {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, mailbox: { select: { id: true } } } });
    return { email: u?.email ?? null, mailboxId: u?.mailbox?.id ?? null };
  },
  write: (row) => prisma.auditLog.create({ data: { ...row, changes: row.changes as never } }),
};

/**
 * Records one owner action. Resolves to true when a row was written. Never
 * throws — an audit failure must not break the user's action.
 */
export async function recordOwnerAction(e: OwnerActionEvent, deps: OwnerAuditDeps = defaultDeps): Promise<boolean> {
  try {
    if (!isAlwaysWrittenOwnerAction(e.action) && !(await deps.auditEnabled())) return false;
    const row = ownerAuditRow(e, await deps.owner(e.userId));
    await deps.write(row);
    emitLogEvent({
      category: 'audit',
      action: row.action,
      outcome: 'success',
      fields: {
        user: { id: row.actorId, ...(row.actorEmail ? { name: row.actorEmail, email: row.actorEmail } : {}) },
        ...(row.ipAddress ? { source: { ip: row.ipAddress } } : {}),
        ...(row.userAgent ? { user_agent: { original: row.userAgent } } : {}),
        coremail: { target: { type: row.targetType, id: row.targetId }, changes: row.changes },
      },
    });
    return true;
  } catch (err) {
    log.error({ err, action: e.action }, 'Owner action audit write failed');
    return false;
  }
}
