/**
 * v7.0.0: EWS removed — /EWS and /OAB answer 404 for every method instead of
 * falling through to the SPA index.html (Express paths are case-insensitive, so
 * /EWS also covers /ews).
 * 10.12: one exception — POST of exactly /EWS/Exchange.asmx goes to the
 * mapi-server, which answers only the availability operation (free/busy for
 * desktop clients with a MAPI account, mapi-server `ews/handler.ts`). Every
 * other method, path below /EWS (also a trailing slash) and /OAB stays 404.
 */
import type { Express, RequestHandler } from 'express';

export const EWS_AVAILABILITY_PATH = /^\/ews\/exchange\.asmx$/i;
export const GONE_PREFIXES = ['/EWS', '/OAB'];

export function mountLegacyPaths(app: Express, availability: RequestHandler): void {
  app.post(EWS_AVAILABILITY_PATH, availability);
  app.use(GONE_PREFIXES, (_req, res) => { res.status(404).json({ error: 'Not found' }); });
}
