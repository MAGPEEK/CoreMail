/**
 * 10.13: Admin API — log forwarding to a SIEM (docs/log-forwarding.md).
 *
 *   GET  /api/v1/admin/compliance/log-forwarding       settings (never the webhook secret, only
 *                                                       `hasSecret`) + counters of every service process
 *   PUT  /api/v1/admin/compliance/log-forwarding       partial change {syslog?, webhook?, redaction?};
 *                                                       audit `settings.log-forwarding.update` (from/to
 *                                                       diff; the secret only as `secretChanged`)
 *   POST /api/v1/admin/compliance/log-forwarding/test  one test event to every enabled target of the
 *                                                       SAVED settings, sent right away; coarse results;
 *                                                       10.13 review: 5 per admin per minute (429 RATE_LIMITED,
 *                                                       LOG_FORWARDING_TEST_LIMIT / _WINDOW_SEC)
 *
 * Area compliance (read/write COMPLIANCE_MANAGEMENT, ORGANIZATION_MANAGEMENT) + requireUnscoped → org:
 * whoever controls the targets receives the audit, security and mail-flow events of every domain.
 */
import { Router, type Router as RouterType, type Request, type Response } from 'express';
import {
  loadLogForwarding, readLogForwardingStatus, saveLogForwarding, sendLogForwardingTest,
  validateLogForwardingInput, viewOf, type LogForwardingView, type ProcessForwardingStatus,
} from '@coremail/storage';
import { createLogger } from '@coremail/core';
import { requireArea } from '../../middleware/auth.js';
import { requireUnscoped } from '../../middleware/admin-scope.js';
import { audit, auditContext } from '../../lib/audit.js';
import { createUserRateLimiter, envInt } from '../../lib/user-rate-limit.js';

const log = createLogger('admin:log-forwarding');

export const adminLogForwardingRouter: RouterType = Router();
adminLogForwardingRouter.use(requireArea('compliance'), requireUnscoped);

/** Pure: dotted paths whose value differs between two views (`{ 'syslog.host': {from, to} }`). */
export function viewDiff(before: LogForwardingView, after: LogForwardingView): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const section of ['syslog', 'webhook', 'redaction'] as const) {
    const a = before[section] as unknown as Record<string, unknown>;
    const b = after[section] as unknown as Record<string, unknown>;
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (key === 'hasSecret' || key === 'secretUnreadable') continue;
      // the CA PEM is long — only whether it changed
      const show = (v: unknown) => (key === 'caPem' ? (v ? 'set' : null) : v);
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) out[`${section}.${key}`] = { from: show(a[key]), to: show(b[key]) };
    }
  }
  return out;
}

async function statusOrEmpty(): Promise<{ processes: ProcessForwardingStatus[]; statusUnavailable?: true }> {
  try {
    return { processes: await readLogForwardingStatus() };
  } catch (err) {
    log.warn({ err }, 'Log forwarding status not readable');
    return { processes: [], statusUnavailable: true };
  }
}

adminLogForwardingRouter.get('/', async (_req: Request, res: Response) => {
  const stored = await loadLogForwarding();
  res.json({ settings: viewOf(stored.config, stored), ...(await statusOrEmpty()) });
});

adminLogForwardingRouter.put('/', async (req: Request, res: Response) => {
  const before = await loadLogForwarding();
  const r = validateLogForwardingInput(req.body, before.config);
  if (!r.ok) {
    res.status(400).json({ error: r.error, field: r.field, code: 'INVALID_SETTING' });
    return;
  }
  const actor = req.apiUser!;
  const saved = await saveLogForwarding(r.config, r.secretChanged, actor.email);
  const changes: Record<string, unknown> = viewDiff(viewOf(before.config, before), viewOf(saved.config, saved));
  if (r.secretChanged) changes['secretChanged'] = true;
  if (Object.keys(changes).length > 0) {
    audit({
      actorId: actor.userId, actorEmail: actor.email,
      action: 'settings.log-forwarding.update', targetType: 'settings', targetId: 'log_forwarding',
      changes, ...auditContext(req),
    });
  }
  res.json({ settings: viewOf(saved.config, saved), ...(await statusOrEmpty()) });
});

/** Each test opens connections to admin-chosen hosts — keep it from becoming a probe loop. */
export const logForwardingTestLimiter = createUserRateLimiter({
  scope: 'log-forwarding-test',
  limit: envInt('LOG_FORWARDING_TEST_LIMIT', 5),
  windowSec: Math.max(1, envInt('LOG_FORWARDING_TEST_WINDOW_SEC', 60)),
});

adminLogForwardingRouter.post('/test', logForwardingTestLimiter.middleware, async (req: Request, res: Response) => {
  const { config } = await loadLogForwarding();
  if (!config.syslog.enabled && !config.webhook.enabled) {
    res.status(409).json({ error: 'No target is enabled', code: 'NO_TARGET' });
    return;
  }
  const actor = req.apiUser!;
  const results = await sendLogForwardingTest(config, { user: { id: actor.userId, name: actor.email } });
  res.json({ results });
});
