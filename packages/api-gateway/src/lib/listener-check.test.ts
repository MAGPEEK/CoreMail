import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkListener, internalPorts } from './listener-check.js';

test('a listener is checked on this server only', async () => {
  const probed: string[] = [];
  const check = (address: string, open: boolean) => checkListener({ address, port: 993 }, {
    probe: async (host) => { probed.push(host); return open; }, localAddresses: () => ['127.0.0.1', '10.0.0.5'],
  });
  assert.equal(await check('0.0.0.0', true), 'ok');
  assert.equal(await check('0.0.0.0', false), 'closed');
  assert.equal(await check('10.0.0.5', true), 'ok');
  assert.equal(await check('10.0.0.9', true), 'fallback', 'address of another machine: the server listens on all interfaces');
  assert.equal(await check('10.0.0.9', false), 'closed');
  assert.deepEqual(probed, ['127.0.0.1', '127.0.0.1', '10.0.0.5', '127.0.0.1', '127.0.0.1'], 'the other machine is never asked');
});

test('internal ports: the local HTTP services, not remote ones', () => {
  const ports = internalPorts(443, { AUTH_SERVICE_URL: 'http://auth.example:3003' });
  assert.ok(ports.has(443) && ports.has(3000) && ports.has(3005));
  assert.ok(!ports.has(3003) && !ports.has(993));
});
