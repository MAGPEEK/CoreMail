/**
 * Legacy /owa/* bookmarks → the same path under the root (10.9.3).
 *
 * The target is always a same-origin path: every leading `/` and `\` of the
 * rest is dropped before a single `/` is put in front, so `/owa//evil.example`
 * or `/owa/\evil.example` can no longer become a protocol-relative redirect to
 * another host (open redirect). The query string is kept.
 */
import type { Request, Response } from 'express';

export function owaRedirectTarget(originalUrl: string): string {
  const q = originalUrl.indexOf('?');
  const path = q === -1 ? originalUrl : originalUrl.slice(0, q);
  const query = q === -1 ? '' : originalUrl.slice(q);
  // Express routes are case-insensitive: /OWA/... reaches the handler too.
  // Control characters / whitespace are dropped as well (browsers ignore them).
  const rest = path.replace(/^\/owa/i, '').replace(/^[/\\\s\x00-\x1f]+/, '');
  return `/${rest}${query}`;
}

export function owaRedirect(req: Request, res: Response): void {
  res.redirect(301, owaRedirectTarget(req.originalUrl));
}
