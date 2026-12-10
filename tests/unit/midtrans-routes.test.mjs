import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createPostgresReservationApi } from '../../prototype/backend/postgres/reservation-api.js';
import { createMidtransClient } from '../../prototype/backend/postgres/midtrans-client.js';

const id = 'a'.repeat(32), order = 'SH-MT-' + 'b'.repeat(40);
const cookie = role => ({ customer: '1', other: '2', staff: '3' }[role] || '0').repeat(64);
const sessions = new Map(['customer', 'other', 'staff'].map((role, i) => [createHash('sha256').update(cookie(role)).digest('hex'), { id: i + 1, role: role === 'other' ? 'customer' : role }]));
async function setup({ configured = true } = {}) {
  let providerCalls = 0, sessionCalls = 0;
  const attempt = { order_id: order, reservation: id, amount: 50000, currency: 'IDR', is_production: false,
    status: 'pending', closed: null, expires: Date.now() + 3600000 };
  const db = {
    async query(sql, args = []) {
      if (sql.startsWith('INSERT INTO salon_config')) return { rows: [] };
      if (sql.includes('FROM sessions s')) { sessionCalls++; return { rows: sessions.has(args[0]) ? [sessions.get(args[0])] : [] }; }
      if (sql.includes('FROM reservations r JOIN visits')) return { rows: args[0] === id ? [{ account: 1, visit_status: 'DONE', total: 50000, method: null }] : [] };
      if (sql === 'SELECT * FROM midtrans_attempts WHERE order_id=$1') return { rows: args[0] === order ? [attempt] : [] };
      if (sql.startsWith('SELECT order_id FROM midtrans_transactions')) return { rows: [] };
      if (sql.startsWith('INSERT INTO midtrans_transactions') || sql.startsWith('UPDATE midtrans_attempts')) return { rows: [] };
      throw new Error('Unexpected mock query: ' + sql);
    },
    transaction(callback) { return callback(db); },
  };
  const client = createMidtransClient({ env: configured ? { MIDTRANS_SERVER_KEY: 'route-test-key' } : {}, fetch: async () => {
    providerCalls++;
    return new Response(JSON.stringify({ order_id: order, transaction_id: 'provider-pending', currency: 'IDR', gross_amount: '50000.00', transaction_status: 'pending', status_code: '201' }));
  } });
  const api = await createPostgresReservationApi(db, { midtrans: { client } });
  async function request(path, { method = 'GET', data, role, headers = {} } = {}) {
    const req = { method, body: data, headers: { 'content-type': 'application/json', ...(role ? { cookie: 'shaga_session=' + cookie(role) } : {}), ...headers } };
    let status, body;
    const res = { writeHead(code) { status = code; }, end(value) { body = JSON.parse(value); }, setHeader() {} };
    await api.handle(req, res, new URL(path, 'https://salon.example.test'));
    return { status, body };
  }
  return { request, providerCalls: () => providerCalls, sessionCalls: () => sessionCalls };
}

test('checkout/status require session, customer ownership, correct method and same-origin writes', async () => {
  const { request, providerCalls } = await setup();
  const checkout = '/api/payments/midtrans/checkout', status = '/api/payments/midtrans/status?id=' + id;
  assert.equal((await request(checkout, { method: 'POST', data: { id } })).status, 401);
  assert.equal((await request(status)).status, 401);
  assert.equal((await request(checkout, { method: 'POST', role: 'staff', data: { id } })).status, 403);
  assert.equal((await request(checkout, { method: 'POST', role: 'other', data: { id } })).status, 404);
  assert.equal((await request(status, { role: 'other' })).status, 404);
  assert.equal((await request(checkout, { role: 'customer' })).status, 405);
  assert.equal((await request(status, { method: 'POST', role: 'customer', data: {} })).status, 405);
  assert.equal((await request(checkout, { method: 'POST', role: 'customer', data: { id }, headers: { origin: 'https://evil.example.test' } })).status, 403);
  assert.equal((await request(checkout, { method: 'POST', role: 'customer', data: { id: 'bad' } })).status, 400);
  assert.equal(providerCalls(), 0);
});

test('notification bypasses session and CSRF but forged callback success cannot bypass provider status', async () => {
  const { request, providerCalls, sessionCalls } = await setup();
  const result = await request('/api/payments/midtrans/notification', { method: 'POST', role: 'staff',
    headers: { origin: 'https://provider.example.test', 'sec-fetch-site': 'cross-site' },
    data: { order_id: order, transaction_status: 'settlement', gross_amount: '1.00', currency: 'USD', transaction_id: 'forged' } });
  assert.deepEqual(result, { status: 200, body: { status: 'pending' } });
  assert.equal(providerCalls(), 1);
  assert.equal(sessionCalls(), 0);
  assert.equal((await request('/api/payments/midtrans/notification')).status, 405);
});

test('unconfigured checkout returns 503 instead of creating an attempt or exposing configuration', async () => {
  const { request, providerCalls } = await setup({ configured: false });
  const result = await request('/api/payments/midtrans/checkout', { method: 'POST', role: 'customer', data: { id } });
  assert.equal(result.status, 503);
  assert.equal(providerCalls(), 0);
  assert.ok(!JSON.stringify(result.body).includes('MIDTRANS_SERVER_KEY'));
});
