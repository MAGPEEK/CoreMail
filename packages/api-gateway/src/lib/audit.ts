/**
 * Audit Log Helper — Phase 10
 *
 * Provides a typed function to write audit log entries.
 * Called from route handlers and middleware.
 *
 * Action naming convention:  "<resource>.<verb>"
 *   mailbox.create / mailbox.delete / mailbox.update
 *   auth.login / auth.login_failed / auth.logout / auth.mfa_enabled
 *   domain.create / domain.delete
 *   rule.create / rule.update / rule.delete
 *   session.revoke / oauth.token_issued / oauth.token_revoked
 *   gateway.settings_updated / retention.run / journaling.rule_created
 */

import { prisma } from '@coremail/storage/prisma';
import { createLogger } from '@coremail/core';
import type { Request } from 'express';

const log = createLogger('audit');

export interface AuditEntry {
  actorId?: string;
  actorEmail?: string;
  action: string;
  targetType?: string;
  targetId?: string;
  targetName?: string;
  ipAddress?: string;
  userAgent?: string;
  /** 10.13: X-Request-Id of the request (auditContext sets it) */
  requestId?: string;
  changes?: Record<string, unknown>;
  success?: boolean;
  errorMsg?: string;
}

/**
 * v3.18.30: in-memory cache (60s TTL) for the auditLogEnabled flag. Avoids a
 * database hit on every audit write. Invalidated via the Redis channel
 * `settings:reload` (see the global-settings.ts save handler).
 */
let _auditEnabledCache: { value: boolean; expiresAt: number } | null = null;

export function invalidateAuditCache(): void { _auditEnabledCache = null; }

async function isAuditEnabled(): Promise<boolean> {
  if (_auditEnabledCache && _auditEnabledCache.expiresAt > Date.now()) {
    return _auditEnabledCache.value;
  }
  try {
    const s = await prisma.serverSettings.findUnique({
      where: { id: 'singleton' },
      select: { auditLogEnabled: true },
    });
    const enabled = s?.auditLogEnabled ?? true;
    _auditEnabledCache = { value: enabled, expiresAt: Date.now() + 60_000 };
    return enabled;
  } catch {
    return true; // fail-safe: keep logging on DB error
  }
}

/**
 * v3.18.30: audit actions that must ALWAYS be logged — even when the
 * global toggle is off. Central: all settings changes and the audit toggle
 * itself (compliance requirement — otherwise one could silently disable
 * logging, exfiltrate data, and re-enable it).
 */
// The audit middleware names actions after the path (mailboxes.delete,
// domains.delete, audit-log.export.csv.get, …) — the plural forms are the ones
// that actually occur; the singular forms cover explicit audit() calls.
// 10.3: `mcp.` — every admin MCP tool call and every MCP token / switch change
// (machine-driven admin access must always stay traceable).
// 10.4.2: 'setup.secrets.' (setup wizard secrets download) and 'server.restart' (container restart from the BCP).
// 10.5: attack protection — unlocks, block list / exception changes, its settings, automatic blocks.
// 10.6: 'setup.certificate.' (setup wizard Let's Encrypt pre-flight / order / HTTPS assignment).
// 10.6: 'auth.register.' (self-registration: account created by an anonymous visitor, admin approve / reject).
// 10.6: 'auth.password-reset.' / 'auth.recovery-email.' (self-service password reset, docs/password-reset.md).
// 10.9.4: 'auth.password-change' (the user's own password change, re-authenticated).
// 10.6: 'passkey.' and the per-mailbox sign-in changes (passkey policy, MFA reset, passkey removal).
// 10.6 review: 'mfa.' (per-user MFA overrides, remembered-device revocation by an admin) and
// 'user.mfa.' (the user's own remembered devices) — sign-in factor changes are always traceable.
// 10.12.1: 'compliance.retention.' (retention policies, tags, assignments, runs — they delete mail) and
// deleting backup jobs / archives / schedules ('backups.jobs.delete' … and the explicit 'backup.job.delete' …).
// 10.12.1 review: restores write mailbox content ('backups.restore.post', 'backups.import.post', the explicit
// 'backup.restore' / 'backup.mbox.import'); 'ldap.' = LDAP connection changes (who may sign in, which accounts
// the sync deactivates), manual syncs and the forced sync 'ldap.sync.force'.
// 'backup.pin' / 'backup.unpin' / 'backup.retention.update' decide which backups are deleted.
// 'backup.budget.update' decides whether the monthly ZIP copy is written; 'backup.import.*' (old ZIP backups taken
// over, each ZIP deleted) is covered by 'backup.import'.
// 'backup.job.discard' removes the entry of a backup that lies on a former storage (its files stay there).
// 'backup.store.moved.reset': older backups expire again although they were noted as lying on a former storage.
// 'backup.copy-target.*' decides where the monthly ZIP copy goes: the server connects to that address.
// 'backup.store-move.*' puts all backups on another storage, and deletes them at the one they left; '.leave' gives up the external storage with the backups on it.
// 'backup.store.gc' (a pass over the deduplicated store, which deletes objects no backup lists any more).
// 'backup.archive.browse' (senders and subjects of a backup were listed) and 'backup.download.items'
// (messages of a backup downloaded) read mailbox content; 'backup.restore.items' is covered by 'backup.restore'.
// 12.8: 'smime.' — mail CA, mailbox certificates, every export of a private key.
export const ALWAYS_AUDIT = /^(settings\.|smime\.|audit\.|audit-log\.|user\.role|mailbox(es)?\.delete|domains?\.delete|mcp\.|setup\.(secrets|certificate)\.|server\.restart|security\.(lock|ip|ip-rule|protection)\.|auth\.register\.|auth\.(password-reset|recovery-email|password-change)|passkey\.|mailbox\.(passkey-policy|mfa|passkeys)\.|mfa\.|user\.mfa\.|compliance\.retention\.|sso\.|backups?\.(jobs?|archive|schedules?)\.delete$|backup\.job\.discard$|backups?\.(restore|import|mbox\.import)(\.|$)|ldap\.|backups?\.(mailbox\.trigger|job\.download|archive\.download|archive\.browse|download\.items|pin|unpin|expire|retention\.update|budget\.update|store\.moved\.reset|copy-target\.(update|remove|check)|store-move\.(start|cancel|cleanup|leave)|store\.gc(\.post)?|store\.import\.(post|delete))$)/i;

/**
 * Write an audit log entry asynchronously (fire-and-forget).
 * Never throws — audit failures must not break the main flow.
 *
 * v3.18.30: respects ServerSettings.auditLogEnabled — when off, normal
 * events are not logged. Critical actions (ALWAYS_AUDIT) are always logged
 * regardless of the toggle.
 */
export function audit(entry: AuditEntry): void {
  void auditNow(entry).catch((err: unknown) => log.error({ err, action: entry.action }, 'Audit log write failed'));
}

/**
 * 10.4.2: the awaitable form of audit() — resolves once the row is in the
 * database (or skipped: toggle off and the action is not critical) and
 * REJECTS when the write fails. For actions that must not go ahead without
 * their audit row (server restart).
 */
export async function auditNow(entry: AuditEntry): Promise<void> {
  const isCritical = ALWAYS_AUDIT.test(entry.action);
  if (!isCritical) {
    const enabled = await isAuditEnabled();
    if (!enabled) return;
  }

  await prisma.auditLog.create({
    data: {
      ...(entry.actorId !== undefined ? { actorId: entry.actorId } : {}),
      ...(entry.actorEmail !== undefined ? { actorEmail: entry.actorEmail } : {}),
      action: entry.action,
      ...(entry.targetType !== undefined ? { targetType: entry.targetType } : {}),
      ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
      ...(entry.targetName !== undefined ? { targetName: entry.targetName } : {}),
      ...(entry.ipAddress !== undefined ? { ipAddress: entry.ipAddress } : {}),
      ...(entry.userAgent !== undefined ? { userAgent: entry.userAgent } : {}),
      ...(entry.requestId !== undefined ? { requestId: entry.requestId } : {}),
      ...(entry.changes !== undefined ? { changes: entry.changes as unknown as Record<string, string> } : {}),
      success: entry.success ?? true,
      ...(entry.errorMsg !== undefined ? { errorMsg: entry.errorMsg } : {}),
    },
  });
}

/**
 * Extract audit context from an Express request.
 * 10.13: also the request id (X-Request-Id, set or validated by the requestId middleware).
 */
export function auditContext(req: Request): Pick<AuditEntry, 'ipAddress' | 'userAgent' | 'requestId'> {
  const requestId = req.get('x-request-id');
  return {
    ...(requestId ? { requestId } : {}),
    // v6: req.ip honours TRUST_PROXY; the raw X-Forwarded-For header is
    // client-controlled and must never be recorded as the actor IP.
    ipAddress: req.ip ?? req.socket?.remoteAddress ?? '',
    userAgent: req.get('user-agent') ?? '',
  };
}

/**
 * GET paths that count as audit-relevant despite being read operations and must
 * be logged as well (data export, compliance evaluation, raw source access).
 *
 * Compliance background: whoever exports audit data or reads raw mail content
 * is audited themselves — otherwise an admin could exfiltrate data without a trace.
 */
export const AUDIT_SENSITIVE_GET = [
  /^\/audit-log\/export\.(csv|pdf|jsonl?)$/i, // 10.13: jsonl (SIEM pull with a `since` cursor)
  /^\/audit-log\/anomalies$/i,
  // 8.0.x: backup downloads hand out mailbox content
  /^\/backups\/download\/[^/]+\/?$/i,
  /^\/backups\/archive\/download\/?$/i,
  // message-trace CSV (mail-flow metadata of every user)
  /^\/message-trace\/export\/?$/i,
];

/**
 * Express middleware that auto-audits admin API calls.
 *
 * - Mutating ops (POST/PUT/PATCH/DELETE) → always audited
 * - Sensitive GET (audit-log exports, anomalies) → audited as well
 *
 * NOTE: Mounted via `app.use('/api/v1/admin', auditMiddleware)`. Express strips
 * the mount prefix → req.path is relative (e.g. '/mailboxes/123').
 *
 * IMMUTABILITY note (meta-logging): this middleware writes directly to the
 * `audit_log` table, which has no DELETE endpoint. Even admins can neither
 * delete nor modify entries (GDPR/SOX/HIPAA/TISAX/ISO 27001).
 * Any attempt to disable the middleware at runtime requires a code deploy
 * and is therefore traceable via Git/CI/CD.
 */
export function auditMiddleware(
  req: Request,
  res: import('express').Response,
  next: import('express').NextFunction,
): void {
  const mutating = ['POST', 'PUT', 'PATCH', 'DELETE'];
  // a dry run changes nothing; the retention dialog asks for one at every typing pause
  const isMutating = mutating.includes(req.method) && !/^\/backups\/schedules\/[^/]+\/retention-preview\/?$/.test(req.path);
  const isSensitiveGet = req.method === 'GET' && AUDIT_SENSITIVE_GET.some((re) => re.test(req.path));

  if (!isMutating && !isSensitiveGet) {
    next();
    return;
  }

  // v3.18.34 CRITICAL BUG FIX: capture req.path NOW.
  // Express mutates req.url/req.path when descending into sub-routers (e.g.
  // `app.use('/api/v1/admin/certificates', certRouter)` sets req.path in the
  // sub-router to '/cmplad51y0…/activate-https' instead of '/certificates/cmplad…').
  // In the `res.on('finish')` callback the path is the mutated one — hence the
  // audit log contained actions like `cmplad51y0.post` instead of `certificates.post`.
  const capturedPath = req.path;
  const capturedMethod = req.method;

  // CRITICAL: log only after the response ends so that `req.apiUser` has
  // already been set by `requireAuth` (in the individual router mounts).
  // Before the fix logging was synchronous → apiUser was undefined → actor always empty.
  // Also, after the response we know the HTTP status (success / error).
  res.on('finish', () => {
    // a route that writes its own entry (with the target) says so: 'success' = only a successful one, 'always' = also this refusal
    const own = res.locals['ownAudit'] as 'success' | 'always' | undefined;
    if (own === 'always' || (own === 'success' && res.statusCode < 400)) return;
    const user = (req as Request & { apiUser?: { userId: string; email: string } }).apiUser;
    const success = res.statusCode >= 200 && res.statusCode < 400;
    const { action, targetType, targetId } = buildAction(capturedMethod, capturedPath);

    audit({
      ...(user?.userId !== undefined ? { actorId: user.userId } : {}),
      ...(user?.email !== undefined ? { actorEmail: user.email } : {}),
      action,
      targetType,
      ...(targetId ? { targetId } : {}),
      success,
      ...(!success ? { errorMsg: `HTTP ${res.statusCode}` } : {}),
      ...auditContext(req),
    });
  });

  next();
}

/**
 * v3.18.34: CUID-aware action builder. From the path relative to the audit
 * middleware mount point (e.g. `/certificates/<cuid>/activate-https`) it derives:
 *   action     = 'certificates.activate-https.post'  (CUIDs do NOT become part of the action string)
 *   targetType = 'certificates'                        (always the first segment)
 *   targetId   = '<cuid>'                              (last CUID segment in the path)
 *
 * Examples:
 *   DELETE /backups/jobs/<cuid>       → backups.jobs.delete           targetId=<cuid>
 *   GET    /audit-log/anomalies        → audit-log.anomalies.get
 *   POST   /certificates/<cuid>/activate-https
 *                                       → certificates.activate-https.post  targetId=<cuid>
 *   PUT    /settings/security          → settings.security.put
 *   DELETE /mailboxes/<cuid>           → mailboxes.delete              targetId=<cuid>
 */
export function buildAction(
  method: string,
  path: string,
): { action: string; targetType: string; targetId?: string } {
  const verb = method.toLowerCase();
  const parts = path.replace(/^\//, '').replace(/\/$/, '').split('/').filter(Boolean);
  const resource = parts[0] ?? 'unknown';

  // CUID: 25 chars, starts with 'c' followed by 24 [a-z0-9] chars
  const isCuid = (s: string): boolean => /^c[a-z0-9]{24}$/.test(s);

  // The last CUID segment is targetId; all non-CUID segments form the action.
  let targetId: string | undefined;
  const actionParts: string[] = [resource];
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i]!;
    if (isCuid(seg)) {
      targetId = seg;
    } else {
      actionParts.push(seg);
    }
  }

  return {
    action: `${actionParts.join('.')}.${verb}`,
    targetType: resource,
    ...(targetId ? { targetId } : {}),
  };
}
