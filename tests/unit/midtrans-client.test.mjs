import assert from 'node:assert/strict';
import test from 'node:test';
import { createMidtransClient, validateMidtransRedirect } from '../../prototype/backend/postgres/midtrans-client.js';

const env = { MIDTRANS_SERVER_KEY: 'unit-test-key' };
const attempt = { order_id: 'SH-MT-' + 'a'.repeat(40), amount: 50000, is_production: false, created: 1797000000000 };
const redirect = 'https://app.sandbox.midtrans.com/snap/v4/redirection/test-token';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

test('Snap uses the DB snapshot, sandbox, bounded expiry and per-order notification override', async () => {
  let captured;
  const notification = 'https://salon.example.test/api/payments/midtrans/notification';
  const client = createMidtransClient({ env: { ...env, MIDTRANS_NOTIFICATION_URL: notification }, fetch: async (url, options) => {
    captured = { url, options }; return json({ redirect_url: redirect });
  } });
  assert.deepEqual(await client.create(attempt), redirect);
  assert.equal(captured.url, 'https://app.sandbox.midtrans.com/snap/v1/transactions');
  assert.equal(captured.options.redirect, 'error');
  assert.equal(captured.options.headers['X-Override-Notification'], notification);
  assert.equal(captured.options.headers['Idempotency-Key'], attempt.order_id);
  const payload = JSON.parse(captured.options.body);
  assert.deepEqual(payload.transaction_details, { order_id: attempt.order_id, gross_amount: 50000 });
  assert.equal(Date.parse(payload.expiry.start_time), attempt.created);
  assert.equal(payload.expiry.unit, 'minutes');
  assert.equal(payload.expiry.duration, 60);
  assert.equal(captured.options.signal.aborted, false);
});

test('missing key, unknown mode, invalid callback and environment switches fail closed without network calls', async () => {
  let calls = 0;
  for (const config of [{}, { ...env, MIDTRANS_IS_PRODUCTION: 'FALSE' }, { ...env, MIDTRANS_IS_PRODUCTION: '' },
    { ...env, MIDTRANS_NOTIFICATION_URL: 'http://salon.example.test/hook' },
    { ...env, MIDTRANS_NOTIFICATION_URL: 'https://user:password@salon.example.test/hook' }]) {
    const client = createMidtransClient({ env: config, fetch: async () => { calls++; } });
    await assert.rejects(client.create(attempt), { status: 503 });
  }
  const production = createMidtransClient({ env: { ...env, MIDTRANS_IS_PRODUCTION: 'true' }, fetch: async () => { calls++; } });
  await assert.rejects(production.status(attempt), { status: 503 });
  assert.equal(calls, 0);
});

test('provider redirect rejects lookalikes, wrong environments, credentials and non-Snap paths', () => {
  for (const url of ['http://app.sandbox.midtrans.com/snap/v4/redirection/test',
    'https://app.sandbox.midtrans.com.evil.test/snap/v4/redirection/test',
    'https://app.midtrans.com/snap/v4/redirection/test',
    'https://user:pass@app.sandbox.midtrans.com/snap/v4/redirection/test',
    'https://app.sandbox.midtrans.com:444/snap/v4/redirection/test',
    'https://app.sandbox.midtrans.com/not-snap', redirect + '#bad', null])
    assert.throws(() => validateMidtransRedirect(url, false), { status: 502 });
  assert.equal(validateMidtransRedirect(redirect, false), redirect);
});

test('status 404 remains missing, authentication failures and arbitrary provider errors remain sanitized', async () => {
  const missing = createMidtransClient({ env, fetch: async () => json({ status_code: '404' }, 404) });
  assert.equal(await missing.status(attempt), null);
  const denied = createMidtransClient({ env, fetch: async () => json({ status_code: '401', status_message: 'secret-provider-message' }, 401) });
  await assert.rejects(denied.status(attempt), error => error.status === 503 && !error.message.includes('secret-provider-message'));
  const broken = createMidtransClient({ env, fetch: async () => { throw new Error('secret-provider-message'); } });
  await assert.rejects(broken.create(attempt), error => error.status === 503 && !error.message.includes('secret-provider-message'));
});

test('provider requests abort on timeout rather than retrying a new order', async () => {
  let calls = 0;
  const client = createMidtransClient({ env, timeoutMs: 5, fetch: async (_url, { signal }) => {
    calls++;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  } });
  await assert.rejects(client.create(attempt), { status: 503 });
  assert.equal(calls, 1);
});
