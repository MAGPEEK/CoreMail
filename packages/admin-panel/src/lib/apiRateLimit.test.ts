import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateLimitForm, rateLimitEnvVar, API_RATE_LIMIT_FORM_DEFAULTS } from './apiRateLimit.ts';

test('rateLimitForm: stored values, missing fields fall back to the schema defaults', () => {
  assert.deepEqual(rateLimitForm({}), API_RATE_LIMIT_FORM_DEFAULTS);
  assert.deepEqual(rateLimitForm({ apiRateLimitEnabled: false, apiRateLimitPerUser: 900 }), {
    apiRateLimitEnabled: false, apiRateLimitWindowMin: 15, apiRateLimitPerIp: 500, apiRateLimitPerUser: 900,
  });
});

test('rateLimitEnvVar: names the variable of a field it overrides', () => {
  assert.equal(rateLimitEnvVar(undefined, 'apiRateLimitPerIp'), null);
  assert.equal(rateLimitEnvVar(['apiRateLimitPerIp'], 'apiRateLimitPerIp'), 'API_RATE_LIMIT_PER_IP');
  assert.equal(rateLimitEnvVar(['apiRateLimitPerIp'], 'apiRateLimitPerUser'), null);
});
