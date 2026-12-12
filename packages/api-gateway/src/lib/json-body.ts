/**
 * Body limits of the gateway's own routes, chosen per request (before 10.8.x one
 * global 10 MB JSON limit applied to every request, also before login and on /auth).
 *
 *  - /auth/* (login, refresh, reset, SSO, registration): 64 KiB.
 *  - Requests without a valid access token: 256 KiB — enough for the setup wizard
 *    and public forms, but an anonymous client cannot make the gateway buffer 10 MB.
 *  - Signed-in requests (Bearer token with a valid signature): 10 MB JSON (mail
 *    content with inline images), 1 MB URL-encoded.
 * The token is only checked for its signature here (cheap, synchronous); revocation
 * and roles are checked by requireAuth on the route as before. A larger body is
 * refused with 413 by the shared error middleware — except when it carries an
 * invalid or expired Bearer token: then the answer is the 401 requireAuth gives,
 * so a client refreshes its token and retries instead of reporting "too large".
 */
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';

const KB = 1024;
const MB = 1024 * KB;
export const AUTH_ROUTE_BODY_LIMIT = 64 * KB;
export const ANONYMOUS_BODY_LIMIT = 256 * KB;
export const SIGNED_IN_JSON_LIMIT = 10 * MB;
export const SIGNED_IN_FORM_LIMIT = 1 * MB;

/** Bearer token of a request: absent, present but not valid (forged, expired), valid. */
export type TokenState = 'none' | 'invalid' | 'valid';
export type TokenCheck = (req: Request) => TokenState;

type BodyClass = 'auth' | 'anonymous' | 'signedIn';

/** Pure: which limit class a request falls into. */
export function bodyClassOf(path: string, signedIn: boolean): BodyClass {
  if (path === '/auth' || path.startsWith('/auth/')) return 'auth';
  return signedIn ? 'signedIn' : 'anonymous';
}

/** Bearer-token check for {@link createBodyParsers}. */
export function bearerTokenState(verify: (token: string) => unknown): TokenCheck {
  return (req) => {
    const header = req.get('Authorization') ?? '';
    if (!header.startsWith('Bearer ')) return 'none';
    return verify(header.slice(7)) ? 'valid' : 'invalid';
  };
}

/** JSON + URL-encoded parsers whose limit follows {@link bodyClassOf}. */
export function createBodyParsers(tokenState: TokenCheck): RequestHandler[] {
  const parsers = (json: number, form: number): RequestHandler[] => [
    express.json({ limit: json }),
    express.urlencoded({ extended: false, limit: form }),
  ];
  const byClass: Record<BodyClass, RequestHandler[]> = {
    auth: parsers(AUTH_ROUTE_BODY_LIMIT, AUTH_ROUTE_BODY_LIMIT),
    anonymous: parsers(ANONYMOUS_BODY_LIMIT, ANONYMOUS_BODY_LIMIT),
    signedIn: parsers(SIGNED_IN_JSON_LIMIT, SIGNED_IN_FORM_LIMIT),
  };
  const states = new WeakMap<Request, TokenState>(); // one signature check per request
  const select = (i: number): RequestHandler => (req: Request, res: Response, next: NextFunction) => {
    let token = states.get(req);
    if (token === undefined) { token = tokenState(req); states.set(req, token); }
    const cls = bodyClassOf(req.path, token === 'valid');
    const parse = byClass[cls][i]!;
    if (cls !== 'anonymous' || token !== 'invalid') { parse(req, res, next); return; }
    parse(req, res, (err?: unknown) => {
      if ((err as { type?: string } | undefined)?.type === 'entity.too.large') {
        res.status(401).json({ error: 'Invalid or expired token' }); // as requireAuth
        return;
      }
      next(err);
    });
  };
  return [select(0), select(1)];
}
