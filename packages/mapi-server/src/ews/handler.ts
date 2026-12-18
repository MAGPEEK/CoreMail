/**
 * 10.12: the availability endpoint of desktop clients with a MAPI account —
 * POST /EWS/Exchange.asmx answering ONLY GetUserAvailability (MS-OXWAVLS), the
 * colleagues' free/busy of the scheduling view. EWS itself stays removed (7.0.0):
 * every other operation is a SOAP fault, every other path / method a 404 (the
 * gateway proxies only this POST).
 *
 * Same access rules as /mapi: HTTP Basic through http/auth.ts (verifyMailCredentials
 * with protocol `mapi` — MFA accounts need an app password, shared lockout, plain
 * HTTP refused unless MAPI_ALLOW_PLAIN_HTTP), the `mapi` switch decides after the
 * password (403), the per-account MAPI request limit. Credentials are checked
 * before the body is read or parsed. One request, one answer: no live connection.
 * Data: @coremail/storage free-busy (the REST free/busy rules).
 */
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { createLogger, type FixedWindowLimiter } from '@coremail/core';
import { busyForUser, freeBusyDirectory, type BusySlot, type FreeBusyCaller, type FreeBusyTarget, type UserBusy } from '@coremail/storage';
import { BASIC_CHALLENGE, type Authenticator, type AuthOutcome } from '../http/auth.js';
import { transportOf } from '../emsmdb/handler.js';
import { availabilityResponse, type MailboxAvailability } from './availability.js';
import { EWS_MAX_BODY, parseAvailabilityRequest, SoapFault, soapFault } from './soap.js';

const log = createLogger('mapi:ews');

export const EWS_PATH = '/EWS/Exchange.asmx';

/** The free/busy data source (storage; tests inject a fake). */
export interface FreeBusySource {
  directory(caller: FreeBusyCaller, emails: readonly string[]): Promise<Array<FreeBusyTarget & { email: string }>>;
  busy(caller: FreeBusyCaller, target: FreeBusyTarget, start: Date, end: Date): Promise<UserBusy>;
}

export interface EwsDeps {
  authenticate: Authenticator;
  limiter: FixedWindowLimiter;
  freeBusy?: FreeBusySource;
}

const STORAGE_SOURCE: FreeBusySource = { directory: freeBusyDirectory, busy: busyForUser };

type Admitted = Extract<AuthOutcome, { ok: true }>;

/**
 * Most busy blocks answered per mailbox.
 * shortcut: no fitting MS-OXWAVLS error code for "too many events" was identified, so a mailbox with more is
 * truncated (earliest first, storage sorts by start) and logged; the time after the last
 * block kept then shows free. 2000 keeps a 42-day window of dense calendars whole; raise it
 * (or page) if real calendars hit the log line.
 */
export const MAX_BUSY_BLOCKS = 2000;

function capSlots(slots: readonly BusySlot[], userId: string, targetId: string): readonly BusySlot[] {
  if (slots.length <= MAX_BUSY_BLOCKS) return slots;
  log.info({ userId, targetId, blocks: slots.length, kept: MAX_BUSY_BLOCKS }, 'availability: busy blocks truncated');
  return slots.slice(0, MAX_BUSY_BLOCKS);
}

function sendXml(res: Response, status: number, xml: string): void {
  res.status(status).set('Content-Type', 'text/xml; charset=utf-8').set('Cache-Control', 'no-store').send(xml);
}

export function ewsRouter(deps: EwsDeps): Router {
  const source = deps.freeBusy ?? STORAGE_SOURCE;
  const router = express.Router();

  /** Credentials, switch and request limit — before the body is read. */
  async function admit(req: Request, res: Response, next: NextFunction): Promise<void> {
    const auth = await deps.authenticate(req.get('authorization'), transportOf(req));
    if (!auth.ok) {
      if (auth.status === 401) res.set('WWW-Authenticate', BASIC_CHALLENGE);
      if (auth.retryAfterSec !== undefined) res.set('Retry-After', String(auth.retryAfterSec));
      res.status(auth.status).type('text/plain').send(auth.reason);
      return;
    }
    const rate = await deps.limiter.hit(auth.auth.user.userId);
    if (!rate.allowed) {
      res.status(503).set('Retry-After', String(rate.retryAfterSec)).type('text/plain').send('too many requests');
      return;
    }
    res.locals['ewsAuth'] = auth;
    next();
  }

  async function handle(req: Request, res: Response): Promise<void> {
    const { auth } = res.locals['ewsAuth'] as Admitted;
    const user = auth.user;
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    let request;
    try {
      request = parseAvailabilityRequest(body);
    } catch (err) {
      if (!(err instanceof SoapFault)) throw err;
      log.debug({ userId: user.userId, code: err.responseCode }, 'availability request refused');
      sendXml(res, 500, soapFault(err));
      return;
    }

    const results: MailboxAvailability[] = [];
    const fb = request.freeBusy;
    if (fb) {
      const wanted = [...new Set(request.mailboxes.map((a) => a.toLowerCase()).filter(Boolean))];
      const caller = { userId: user.userId, domainId: user.domainId };
      const users = await source.directory(caller, wanted);
      const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
      // a mailbox asked for more than once (any case) is answered once: the same result object,
      // which availabilityResponse renders once (an unresolved address keeps its own text)
      const answered = new Map<string, MailboxAvailability>();
      const [start, end] = [new Date(fb.start), new Date(fb.end)];
      for (const address of request.mailboxes) {
        const target = byEmail.get(address.toLowerCase());
        if (!target) { results.push({ kind: 'notFound', address }); continue; }
        let result = answered.get(target.id);
        if (!result) {
          const info = await source.busy(caller, target, start, end);
          result = info.visible ? { kind: 'ok', detailed: info.detailed, slots: capSlots(info.slots, user.userId, target.id) } : { kind: 'noAccess' };
          answered.set(target.id, result);
        }
        results.push(result);
      }
    }
    log.info({ userId: user.userId, mailboxes: request.mailboxes.length, view: fb?.view ?? 'none' }, 'availability answered');
    sendXml(res, 200, availabilityResponse(request, results));
  }

  const safe = (h: (req: Request, res: Response, next: NextFunction) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction): void => { h(req, res, next).catch(next); };

  router.post(EWS_PATH, safe(admit), express.raw({ type: () => true, limit: EWS_MAX_BODY }), safe(handle));

  // Errors of this route stay SOAP (the MAPI error handler answers with X-ResponseCode framing).
  router.use(EWS_PATH, (err: Error & { type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) { next(err); return; }
    if (err.type === 'entity.too.large') {
      sendXml(res, 413, soapFault(new SoapFault('ErrorInvalidRequest', 'The request is too large.')));
      return;
    }
    log.error({ err }, 'availability request failed');
    sendXml(res, 500, soapFault(new SoapFault('ErrorInternalServerError', 'An internal server error occurred.'), 'Server'));
  });
  return router;
}
