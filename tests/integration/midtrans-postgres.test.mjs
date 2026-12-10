import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { createPostgresDatabase } from '../../prototype/backend/postgres/database.js';
import { createMidtransClient } from '../../prototype/backend/postgres/midtrans-client.js';
import { createMidtransPayments } from '../../prototype/backend/postgres/midtrans.js';
import { createSettlement } from '../../prototype/backend/postgres/settlement.js';
import { createPostgresReservationApi } from '../../prototype/backend/postgres/reservation-api.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL && process.env.SHAGA_TEST_DISPOSABLE === 'yes');
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

test('Midtrans lifecycle uses durable PostgreSQL attempts and serializes all payment writers', { skip: !enabled, timeout: 30000 }, async t => {
  const db = createPostgresDatabase(process.env.TEST_DATABASE_URL);
  const ids = [], actors = [], creates = [], statuses = new Map();
  let clock = Date.now(), rejectNextCreate = false, rejectStatus = false, createGate;
  const one = async (sql, values = []) => (await db.query(sql, values)).rows[0];
  const client = createMidtransClient({ env: { MIDTRANS_SERVER_KEY: 'integration-test-key', MIDTRANS_IS_PRODUCTION: 'false',
    MIDTRANS_NOTIFICATION_URL: 'https://salon.example.test/api/payments/midtrans/notification' }, fetch: async (url, options) => {
    if (options.method === 'POST') {
      const payload = JSON.parse(options.body);
      creates.push(payload);
      assert.equal(options.headers['X-Override-Notification'], 'https://salon.example.test/api/payments/midtrans/notification');
      if (rejectNextCreate) { rejectNextCreate = false; throw new Error('simulated ambiguous network failure'); }
      if (createGate) { const gate = createGate; createGate = undefined; gate.started(); await gate.wait; }
      return json({ redirect_url: 'https://app.sandbox.midtrans.com/snap/v4/redirection/' + payload.transaction_details.order_id });
    }
    if (rejectStatus) throw new Error('simulated provider outage');
    const order = decodeURIComponent(new URL(url).pathname.split('/')[2]);
    const result = statuses.get(order);
    return result ? json(result) : json({ status_code: '404' }, 404);
  } });
  const payments = createMidtransPayments(db, { client, now: () => clock });
  const settlement = createSettlement(db), params = new URLSearchParams();
  let owner, staff, other;
  const latest = id => one('SELECT * FROM midtrans_attempts WHERE reservation=$1 ORDER BY created DESC,order_id DESC LIMIT 1', [id]);
  const publish = (attempt, overrides = {}) => statuses.set(attempt.order_id, {
    order_id: attempt.order_id, currency: 'IDR', gross_amount: attempt.amount + '.00',
    transaction_id: 'tx-' + attempt.order_id, transaction_status: 'pending', status_code: '201', ...overrides,
  });
  async function fixture({ total = 50000, visit = 'DONE', invoice = true } = {}) {
    const id = randomBytes(16).toString('hex'); ids.push(id);
    await db.transaction(async tx => {
      await tx.query(`INSERT INTO reservations(id,account,service,capster,day,start,"end",name,phone,status)
        VALUES($1,$2,'test','test','2099-01-01',1,2,'Test','08123456789','CONFIRMED')`, [id, owner.id]);
      await tx.query("INSERT INTO visits(reservation,day,ticket,status,arrived,channel) VALUES($1,$2,1,$3,1,'RESERVASI')", [id, 'midtrans-' + id, visit]);
      await tx.query('INSERT INTO booking_terms(reservation,price,duration) VALUES($1,$2,45)', [id, total]);
      await tx.query("INSERT INTO reservation_items(reservation,position,service,name,price,duration) VALUES($1,0,'test','Test',$2,45)", [id, total]);
      if (invoice) await tx.query('INSERT INTO invoices(reservation,original_total,total,created,created_by) VALUES($1,$2,$2,$3,$4)', [id, total, clock, staff.id]);
    });
    return id;
  }
  const manual = id => settlement.route(staff, '/api/settlement/pay', params, { id, method: 'CASH', received: true });
  const adjust = (id, total = 40000) => settlement.route(staff, '/api/settlement/adjust', params, { id, total, reason: 'Koreksi pengujian' });
  try {
    for (const role of ['customer', 'staff', 'customer']) {
      const row = await one("INSERT INTO accounts(email,name,phone,password,role) VALUES($1,'Test','08123456789','not-a-real-password',$2) RETURNING id", ['midtrans-' + randomBytes(16).toString('hex') + '@example.test', role]);
      actors.push(row.id);
    }
    [owner, staff, other] = actors.map((id, i) => ({ id, role: i === 1 ? 'staff' : 'customer' }));
    const token = randomBytes(32).toString('hex');
    await db.query('INSERT INTO sessions(token,account,expires) VALUES($1,$2,$3)', [createHash('sha256').update(token).digest('hex'), staff.id, Date.now() + 3600000]);
    const api = await createPostgresReservationApi(db, { midtrans: { client, now: () => clock } });
    async function staffRequest(path, data) {
      const req = { method: 'POST', body: data, headers: { 'content-type': 'application/json', cookie: 'shaga_session=' + token } };
      let status, body;
      const res = { writeHead(code) { status = code; }, end(value) { body = JSON.parse(value); }, setHeader() {} };
      await api.handle(req, res, new URL(path, 'https://salon.example.test'));
      return { status, body };
    }

    await t.test('eligibility comes from the owning DONE invoice, never caller amounts', async () => {
      const before = creates.length;
      for (const options of [{ invoice: false }, { visit: 'ACTIVE' }, { total: 0 }])
        await assert.rejects(payments.checkout(owner, await fixture(options)), { status: 409 });
      const id = await fixture();
      await assert.rejects(payments.checkout(other, id), { status: 404 });
      await assert.rejects(payments.status(other, id), { status: 404 });
      await assert.rejects(payments.checkout(staff, id), { status: 403 });
      await manual(id);
      await assert.rejects(payments.checkout(owner, id), { status: 409 });
      assert.equal(creates.length, before);
    });

    await t.test('creation commits its attempt before network IO, reuses redirect, and locks adjustments/manual pay', async () => {
      const id = await fixture();
      let started, release, result;
      const starting = new Promise(resolve => { started = resolve; });
      const wait = new Promise(resolve => { release = resolve; });
      createGate = { started, wait };
      const creating = payments.checkout(owner, id);
      try {
        await Promise.race([starting, creating.then(() => { throw new Error('Creation did not wait for mock provider'); })]);
        const attempt = await latest(id);
        assert.equal(attempt.amount, 50000);
        assert.equal(attempt.status, 'creating');
        await assert.rejects(manual(id), { status: 409 });
        await assert.rejects(adjust(id), { status: 409 });
        await assert.rejects(payments.checkout(owner, id), { status: 409 });
      } finally { release(); result = await creating; }
      const before = creates.length;
      assert.deepEqual(await payments.checkout(owner, id), result);
      assert.equal(creates.length, before);
      assert.equal((await latest(id)).amount, 50000);
      assert.equal((await one('SELECT total FROM invoices WHERE reservation=$1', [id])).total, 50000);
    });

    await t.test('ambiguous creation retries only the same persisted order and expiry after the creation lease', async () => {
      const id = await fixture(); rejectNextCreate = true;
      await assert.rejects(payments.checkout(owner, id), { status: 503 });
      const attempt = await latest(id), before = creates.length;
      assert.equal(attempt.status, 'unknown');
      assert.deepEqual(await payments.status(owner, id), { status: 'pending' });
      await assert.rejects(payments.checkout(owner, id), { status: 409 });
      await assert.rejects(manual(id), { status: 409 });
      assert.equal(creates.length, before);
      clock += 31000;
      const recovered = await payments.checkout(owner, id);
      assert.ok(recovered.redirect_url.endsWith(attempt.order_id));
      assert.equal((await latest(id)).order_id, attempt.order_id);
      assert.equal((await latest(id)).expires, attempt.expires);
      assert.deepEqual(creates.at(-1), creates.at(-2));
      assert.equal((await one('SELECT count(*)::int AS count FROM midtrans_attempts WHERE reservation=$1', [id])).count, 1);
    });

    await t.test('fetched identity/amount/currency are verified and provider IDs cannot cross orders', async () => {
      const id = await fixture(); await payments.checkout(owner, id);
      const attempt = await latest(id);
      for (const mismatch of [{ gross_amount: '1.00' }, { currency: 'USD' }, { order_id: 'different-order' },
        { transaction_id: '' }, { transaction_status: 'made-up-status' }]) {
        publish(attempt, { transaction_status: 'settlement', status_code: '200', ...mismatch });
        await assert.rejects(payments.notification({ order_id: attempt.order_id }), { status: 502 });
      }
      assert.equal((await one('SELECT count(*)::int AS count FROM payments WHERE reservation=$1', [id])).count, 0);
      publish(attempt, { transaction_id: 'shared-' + attempt.order_id });
      assert.deepEqual(await payments.status(owner, id), { status: 'pending' });
      const second = await fixture(); await payments.checkout(owner, second);
      const another = await latest(second);
      publish(another, { transaction_id: 'shared-' + attempt.order_id, transaction_status: 'settlement', status_code: '200' });
      await assert.rejects(payments.status(owner, second), { status: 502 });
    });

    await t.test('multiple failed Snap transaction IDs remain retryable; confirmed capture records one system payment', async () => {
      const id = await fixture(); await payments.checkout(owner, id);
      const attempt = await latest(id);
      publish(attempt, { transaction_status: 'capture', fraud_status: 'challenge', status_code: '200' });
      assert.deepEqual(await payments.notification({ order_id: attempt.order_id, transaction_status: 'settlement', gross_amount: '1.00' }), { status: 'pending' });
      assert.equal((await one('SELECT count(*)::int AS count FROM payments WHERE reservation=$1', [id])).count, 0);
      publish(attempt, { transaction_id: 'declined-' + attempt.order_id, transaction_status: 'deny', status_code: '202' });
      assert.deepEqual(await payments.status(owner, id), { status: 'failed' });
      assert.equal((await latest(id)).closed, null);
      await assert.rejects(manual(id), { status: 409 });
      const checkout = await payments.checkout(owner, id);
      assert.ok(checkout.redirect_url.endsWith(attempt.order_id));
      publish(attempt, { transaction_id: 'accepted-' + attempt.order_id, transaction_status: 'capture', fraud_status: 'accept', status_code: '200' });
      const results = await Promise.all([payments.status(owner, id), payments.notification({ order_id: attempt.order_id }), payments.notification({ order_id: attempt.order_id })]);
      assert.deepEqual(results.map(result => result.status), ['paid', 'paid', 'paid']);
      const paid = await one('SELECT * FROM payments WHERE reservation=$1', [id]);
      assert.equal(paid.amount, 50000); assert.equal(paid.method, 'MIDTRANS'); assert.equal(paid.actor, null); assert.equal(paid.midtrans_order_id, attempt.order_id);
      assert.equal((await one("SELECT count(*)::int AS count FROM salon_events WHERE subject=$1 AND action='PAYMENT_RECORDED'", [id])).count, 1);
      publish(attempt, { transaction_id: 'declined-' + attempt.order_id, transaction_status: 'pending' });
      assert.deepEqual(await payments.notification({ order_id: attempt.order_id, transaction_status: 'pending' }), { status: 'paid' });
      assert.equal((await latest(id)).status, 'paid');
      await assert.rejects(manual(id), { status: 409 });
      const detail = await settlement.route(owner, '/api/settlement/detail', new URLSearchParams({ id }), null);
      assert.equal(detail.invoice.method, 'MIDTRANS'); assert.equal(detail.invoice.paid_amount, 50000);
      const report = await settlement.route({ ...staff, role: 'manager' }, '/api/settlement/report', new URLSearchParams({
        from: new Date(clock - 86400000).toISOString().slice(0, 10), to: new Date(clock + 86400000).toISOString().slice(0, 10),
      }), null);
      assert.ok(report.methods.some(method => method.method === 'MIDTRANS' && method.total >= 50000));
    });

    await t.test('only confirmed terminal/missing status after Snap expiry releases the invoice; pending remains locked', async () => {
      const id = await fixture(); await payments.checkout(owner, id);
      const attempt = await latest(id);
      publish(attempt, { transaction_status: 'expire', status_code: '407' });
      clock = attempt.expires - 1;
      assert.deepEqual(await payments.status(owner, id), { status: 'failed' });
      await assert.rejects(adjust(id), { status: 409 });
      clock = attempt.expires + 1;
      assert.deepEqual(await payments.status(owner, id), { status: 'failed' });
      assert.equal((await latest(id)).status, 'failed');
      await adjust(id); await manual(id);
      assert.equal((await one('SELECT method,amount FROM payments WHERE reservation=$1', [id])).amount, 40000);
      const unknown = await fixture(); await payments.checkout(owner, unknown);
      const unknownAttempt = await latest(unknown); clock = unknownAttempt.expires + 1;
      assert.deepEqual(await payments.status(owner, unknown), { status: 'failed' });
      await manual(unknown);
      const pending = await fixture(); await payments.checkout(owner, pending);
      const pendingAttempt = await latest(pending); publish(pendingAttempt); clock = pendingAttempt.expires + 1;
      assert.deepEqual(await payments.status(owner, pending), { status: 'pending' });
      await assert.rejects(manual(pending), { status: 409 });
      await assert.rejects(payments.checkout(owner, pending), { status: 409 });
    });

    await t.test('staff automatically reconciles abandoned expired Snap before adjustment/payment without customer action', async () => {
      const id = await fixture(); await payments.checkout(owner, id);
      const abandoned = await latest(id); clock = abandoned.expires + 1;
      const corrected = await staffRequest('/api/settlement/adjust', { id, total: 40000, reason: 'Koreksi setelah Snap berakhir' });
      assert.equal(corrected.status, 200); assert.equal(corrected.body.total, 40000);
      assert.equal((await latest(id)).status, 'failed');
      const paid = await staffRequest('/api/settlement/pay', { id, method: 'CASH', received: true });
      assert.equal(paid.status, 200); assert.equal(paid.body.method, 'CASH');
      const pending = await fixture(); await payments.checkout(owner, pending);
      const attempt = await latest(pending); publish(attempt); clock = attempt.expires + 1;
      assert.equal((await staffRequest('/api/settlement/pay', { id: pending, method: 'CASH', received: true })).status, 409);
      rejectStatus = true;
      try {
        assert.equal((await staffRequest('/api/settlement/adjust', { id: pending, total: 40000, reason: 'Koreksi' })).status, 503);
      } finally { rejectStatus = false; }
      assert.equal((await latest(pending)).closed, null);
      assert.equal((await one('SELECT count(*)::int AS count FROM payments WHERE reservation=$1', [pending])).count, 0);
    });

    await t.test('verified order expiry permits a new durable order without reopening the old one', async () => {
      const id = await fixture(); await payments.checkout(owner, id);
      const expired = await latest(id);
      publish(expired, { transaction_status: 'expire', status_code: '407' });
      clock = expired.expires + 1;
      assert.deepEqual(await payments.status(owner, id), { status: 'failed' });
      await payments.checkout(owner, id);
      const active = await latest(id);
      assert.notEqual(active.order_id, expired.order_id);
      assert.equal((await one('SELECT count(*)::int AS count FROM midtrans_attempts WHERE reservation=$1', [id])).count, 2);
      publish(expired);
      assert.deepEqual(await payments.notification({ order_id: expired.order_id }), { status: 'failed' });
      assert.equal((await latest(id)).order_id, active.order_id);
      publish(active, { transaction_status: 'settlement', status_code: '200' });
      assert.deepEqual(await payments.status(owner, id), { status: 'paid' });
      publish(expired, { transaction_status: 'settlement', status_code: '200' });
      await assert.rejects(payments.notification({ order_id: expired.order_id }), { status: 409 });
      assert.equal((await one('SELECT count(*)::int AS count FROM payments WHERE reservation=$1', [id])).count, 1);
      assert.equal((await one('SELECT midtrans_order_id FROM payments WHERE reservation=$1', [id])).midtrans_order_id, active.order_id);
    });

    await t.test('cash/checkout races cannot create two payments; adjustment races preserve the amount snapshot', async () => {
      const id = await fixture();
      const race = await Promise.allSettled([payments.checkout(owner, id), manual(id)]);
      assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(race.find(result => result.status === 'rejected').reason.status, 409);
      if (race[0].status === 'fulfilled') {
        const attempt = await latest(id); publish(attempt, { transaction_status: 'settlement', status_code: '200' });
        assert.deepEqual(await payments.notification({ order_id: attempt.order_id }), { status: 'paid' });
      }
      assert.equal((await one('SELECT count(*)::int AS count FROM payments WHERE reservation=$1', [id])).count, 1);
      const adjusted = await fixture();
      const changing = await Promise.allSettled([payments.checkout(owner, adjusted), adjust(adjusted)]);
      assert.equal(changing[0].status, 'fulfilled');
      if (changing[1].status === 'rejected') assert.equal(changing[1].reason.status, 409);
      assert.equal((await latest(adjusted)).amount, (await one('SELECT total FROM invoices WHERE reservation=$1', [adjusted])).total);
    });
  } finally {
    try {
      await db.transaction(async tx => {
        await tx.query('DELETE FROM salon_events WHERE subject=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM invoice_adjustments WHERE reservation=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM payments WHERE reservation=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM midtrans_transactions WHERE order_id IN (SELECT order_id FROM midtrans_attempts WHERE reservation=ANY($1::text[]))', [ids]);
        await tx.query('DELETE FROM midtrans_attempts WHERE reservation=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM invoices WHERE reservation=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM reservation_items WHERE reservation=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM booking_terms WHERE reservation=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM visits WHERE reservation=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM reservations WHERE id=ANY($1::text[])', [ids]);
        await tx.query('DELETE FROM sessions WHERE account=ANY($1::integer[])', [actors]);
        await tx.query('DELETE FROM accounts WHERE id=ANY($1::integer[])', [actors]);
      });
    } finally { await db.close(); }
  }
});
