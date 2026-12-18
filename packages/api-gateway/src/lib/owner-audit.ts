/**
 * 10.13: owner action audit from the REST routes — the caller's own mailbox
 * (storage owner-audit.ts writes the row and forwards it). Fire-and-forget.
 */
import type { Request } from 'express';
import { recordOwnerAction, ruleAuditSummary, ruleForwardTargets, type OwnerAuditAction } from '@coremail/storage';
import { auditContext } from './audit.js';

export function auditOwner(req: Request, action: OwnerAuditAction, changes: Record<string, unknown>): void {
  void recordOwnerAction({ userId: req.apiUser!.userId, action, changes, ...auditContext(req) });
}

/** Rule changes are audited when the rule forwards or redirects before or after the change. */
export function auditRuleChange(
  req: Request, action: OwnerAuditAction, before: Record<string, unknown> | null, after: Record<string, unknown> | null, ruleId: string,
): void {
  if (ruleForwardTargets(before?.['actions']).length === 0 && ruleForwardTargets(after?.['actions']).length === 0) return;
  auditOwner(req, action, {
    ruleId,
    ...(before ? { before: ruleAuditSummary(before) } : {}),
    ...(after ? { after: ruleAuditSummary(after) } : {}),
  });
}
