/**
 * v7.0.0 guard + 10.12 exception: /EWS and /OAB stay 404 for every method and
 * path — only POST of exactly /EWS/Exchange.asmx (any case) reaches the
 * availability endpoint of the mapi-server.
 * Run: node --import tsx --test --test-force-exit src/lib/legacy-paths.test.ts
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { mountLegacyPaths } from './legacy-paths.js';

let server: Server;
let base = '';
before(async () => {
  const app = express();
  mountLegacyPaths(app, (_req, res) => { res.status(299).send('availability'); });
  app.use((_req, res) => { res.status(200).send('spa'); }); // what would follow: the SPA catch-all
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server?.close());

const status = async (method: string, path: string): Promise<number> =>
  (await fetch(`${base}${path}`, { method, ...(method === 'POST' ? { body: '<x/>', headers: { 'Content-Type': 'text/xml' } } : {}) })).status;

test('POST /EWS/Exchange.asmx (any case, with a query) reaches the availability endpoint', async () => {
  for (const p of ['/EWS/Exchange.asmx', '/ews/exchange.asmx', '/EWS/Exchange.asmx?x=1']) assert.equal(await status('POST', p), 299, p);
});

test('everything else below /EWS and /OAB stays 404', async () => {
  for (const m of ['GET', 'PUT', 'DELETE', 'OPTIONS']) assert.equal(await status(m, '/EWS/Exchange.asmx'), 404, m);
  for (const p of [
    '/EWS', '/EWS/', '/EWS/Exchange.asmx/', '/EWS/Exchange.asmx/x', '/EWS/Exchange.asmxx', '/EWS/Services.wsdl',
    '/EWS/mrsproxy.svc', '/ews/exchange.asmx/../Services.wsdl', '/OAB/oab.xml', '/oab',
  ]) {
    assert.equal(await status('POST', p), 404, `POST ${p}`);
    assert.equal(await status('GET', p), 404, `GET ${p}`);
  }
});
