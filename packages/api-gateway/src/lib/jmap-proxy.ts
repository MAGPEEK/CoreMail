/** Proxy to the jmap-server; `.upgrade` forwards /jmap/ws (RFC 8887). */
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { Request, Response } from 'express';
import { createProxyMiddleware } from 'http-proxy-middleware';

export function createJmapProxy(
  target: string,
  setHeaders: (proxyReq: ClientRequest, req: IncomingMessage) => void,
  onError: (err: unknown) => void,
) {
  return createProxyMiddleware({
    target,
    changeOrigin: true,
    // Never `ws: true`: the library would then listen for `upgrade` on the server itself and
    // forward every path of every client, past the block list and the /jmap/ws check (12.8.5).
    on: {
      proxyReq: (proxyReq, req) => {
        proxyReq.path = (req as Request).originalUrl;
        setHeaders(proxyReq, req);
      },
      // WebSocket upgrades (/jmap/ws) are raw IncomingMessages — same overwrite
      proxyReqWs: (proxyReq, req) => { setHeaders(proxyReq, req); },
      error: (err, _req, res) => {
        onError(err);
        if ('writeHead' in res && !('headersSent' in res && res.headersSent)) {
          (res as Response).status(502).json({ error: 'Service temporarily unavailable' });
        }
      },
    },
  });
}
