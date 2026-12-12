/**
 * Request-body parsing of /dav. The parsers run only after davAuthMiddleware
 * (server.ts), so an unauthenticated client cannot make the server buffer a body.
 *
 *  - XML (PROPFIND, PROPPATCH, REPORT, MKCALENDAR): small documents → 1 MiB.
 *  - iCalendar / vCard objects (PUT): 10 MiB.
 * A larger body is refused with 413 by the shared error middleware.
 */
import express, { type RequestHandler } from 'express';

const MB = 1024 * 1024;
/** Largest XML request body (DAV methods; a multiget of 1000 hrefs is ~100 KB). */
export const DAV_XML_BODY_LIMIT = 1 * MB;
/** Largest iCalendar / vCard object body. */
export const DAV_OBJECT_BODY_LIMIT = 10 * MB;

/** Body parsers of the DAV routes (text bodies; the second skips an already parsed body). */
export function davBodyParsers(): RequestHandler[] {
  return [
    express.text({ type: ['application/xml', 'text/xml'], limit: DAV_XML_BODY_LIMIT }),
    express.text({ type: ['text/calendar', 'text/vcard'], limit: DAV_OBJECT_BODY_LIMIT }),
  ];
}
