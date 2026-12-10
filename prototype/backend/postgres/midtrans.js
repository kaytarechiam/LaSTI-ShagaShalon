import { randomBytes } from 'node:crypto';
import { createMidtransClient, validateMidtransRedirect } from './midtrans-client.js';

const one = async (db, sql, args = []) => (await db.query(sql, args)).rows[0];
const fail = (status, message) => { const error = new Error(message); error.status = status; throw error; };
const orderPattern = /^SH-MT-[a-f0-9]{40}$/;
const terminal = new Set(['deny', 'cancel', 'expire', 'failure']);
const recognized = new Set(['settlement', 'capture', 'pending', 'authorize', 'deny', 'cancel', 'expire', 'failure', 'refund', 'partial_refund', 'chargeback', 'partial_chargeback']);
const invoiceSql = `SELECT r.account,v.status AS visit_status,i.total,p.method,p.amount AS paid_amount,p.midtrans_order_id
  FROM reservations r JOIN visits v ON v.reservation=r.id
  LEFT JOIN invoices i ON i.reservation=r.id LEFT JOIN payments p ON p.reservation=r.id WHERE r.id=$1`;
const openAttempt = (db, id) => one(db, 'SELECT * FROM midtrans_attempts WHERE reservation=$1 AND closed IS NULL', [id]);

export function createMidtransPayments(db, { client = createMidtransClient(), now = Date.now } = {}) {
  function customer(account, id) {
    if (!account || account.role !== 'customer') fail(403, 'Pembayaran online hanya untuk pelanggan pemilik tagihan.');
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) fail(400, 'Kunjungan tidak valid.');
  }
  async function owned(tx, account, id) {
    const invoice = await one(tx, invoiceSql, [id]);
    if (!invoice || invoice.account !== account.id) fail(404, 'Tagihan tidak ditemukan.');
    return invoice;
  }
  function payable(invoice) {
    if (invoice.visit_status !== 'DONE' || invoice.total === null) fail(409, 'Tagihan tersedia setelah pelayanan selesai dan dibuat resepsionis.');
    if (invoice.method) fail(409, 'Tagihan sudah lunas.');
    if (!Number.isSafeInteger(invoice.total) || invoice.total <= 0) fail(409, 'Tagihan harus memiliki jumlah positif.');
  }
  function validate(attempt, result) {
    if (result.order_id !== attempt.order_id || result.currency !== attempt.currency ||
        typeof result.gross_amount !== 'string' || !/^\d{1,10}(?:\.0{1,2})?$/.test(result.gross_amount) ||
        Number(result.gross_amount) !== attempt.amount || typeof result.transaction_id !== 'string' ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(result.transaction_id) ||
        typeof result.transaction_status !== 'string' || !recognized.has(result.transaction_status.toLowerCase()))
      fail(502, 'Data transaksi Midtrans tidak sesuai tagihan.');
    return result.transaction_status.toLowerCase();
  }
  async function reconcile(attempt) {
    // The callback is only a hint. All payment facts come from authenticated GET Status.
    const result = await client.status(attempt);
    return db.transaction(async tx => {
      const current = await one(tx, 'SELECT * FROM midtrans_attempts WHERE order_id=$1', [attempt.order_id]);
      const at = now();
      if (!result) {
        if (current.status === 'paid') return { status: 'paid', attempt: current };
        // A missing Core transaction before expiry can still have a payable Snap token.
        if (current.closed === null && at >= current.expires) {
          await tx.query("UPDATE midtrans_attempts SET status='failed',closed=$1,updated=$1 WHERE order_id=$2", [at, current.order_id]);
          return { status: 'failed', attempt: { ...current, status: 'failed', closed: at } };
        }
        return { status: current.closed === null ? 'pending' : 'failed', attempt: current };
      }
      const providerStatus = validate(current, result);
      const binding = await one(tx, 'SELECT order_id FROM midtrans_transactions WHERE transaction_id=$1', [result.transaction_id]);
      if (binding && binding.order_id !== current.order_id) fail(502, 'Identitas transaksi Midtrans tidak sesuai.');
      if (!binding) await tx.query('INSERT INTO midtrans_transactions(transaction_id,order_id,created) VALUES($1,$2,$3)', [result.transaction_id, current.order_id, at]);
      // Earlier failed IDs and delayed pending responses must never regress a paid order.
      if (current.status === 'paid') return { status: 'paid', attempt: current };
      const paid = result.status_code === '200' && (providerStatus === 'settlement' ||
        (providerStatus === 'capture' && result.fraud_status === 'accept'));
      if (paid) {
        const invoice = await one(tx, invoiceSql, [current.reservation]);
        if (!invoice || invoice.visit_status !== 'DONE' || invoice.total !== current.amount)
          fail(409, 'Jumlah tagihan berubah; hubungi salon.');
        const active = await openAttempt(tx, current.reservation);
        if ((active && active.order_id !== current.order_id) ||
            (invoice.method && (invoice.method !== 'MIDTRANS' || invoice.midtrans_order_id !== current.order_id || invoice.paid_amount !== current.amount)))
          fail(409, 'Tagihan sudah memiliki pembayaran lain; hubungi salon.');
        if (!invoice.method) {
          await tx.query("INSERT INTO payments(reservation,amount,method,actor,created,midtrans_order_id) VALUES($1,$2,'MIDTRANS',NULL,$3,$4)", [current.reservation, current.amount, at, current.order_id]);
          await tx.query("INSERT INTO salon_events(actor,subject,action,at) VALUES(NULL,$1,'PAYMENT_RECORDED',$2)", [current.reservation, at]);
        }
        await tx.query("UPDATE midtrans_attempts SET status='paid',provider_status=$1,transaction_id=$2,closed=$3,updated=$3 WHERE order_id=$4", [providerStatus, result.transaction_id, at, current.order_id]);
        return { status: 'paid', attempt: { ...current, status: 'paid', closed: at } };
      }
      if (current.closed !== null) return { status: 'failed', attempt: current };
      // A declined/expired individual payment is not necessarily an expired Snap order.
      const closed = terminal.has(providerStatus) && at >= current.expires ? at : null;
      const state = closed === null ? 'pending' : 'failed';
      await tx.query('UPDATE midtrans_attempts SET status=$1,provider_status=$2,transaction_id=$3,closed=$4,updated=$5 WHERE order_id=$6', [state, providerStatus, result.transaction_id, closed, at, current.order_id]);
      return { status: terminal.has(providerStatus) ? 'failed' : 'pending', attempt: { ...current, status: state, closed } };
    });
  }
  async function prepare(account, id, production) {
    return db.transaction(async tx => {
      const invoice = await owned(tx, account, id);
      payable(invoice);
      const existing = await openAttempt(tx, id);
      if (existing) {
        if (existing.is_production !== production) fail(503, 'Lingkungan pembayaran berbeda; hubungi salon.');
        return { attempt: existing, create: false };
      }
      const at = Math.floor(now() / 1000) * 1000;
      const attempt = { order_id: 'SH-MT-' + randomBytes(20).toString('hex'), reservation: id,
        amount: invoice.total, currency: 'IDR', is_production: production,
        status: 'creating', created: at, updated: at, creation_started: at, expires: at + 3600000, closed: null, redirect_url: null };
      await tx.query(`INSERT INTO midtrans_attempts(order_id,reservation,amount,currency,is_production,status,created,updated,creation_started,expires)
        VALUES($1,$2,$3,$4,$5,'creating',$6,$6,$6,$7)`, [attempt.order_id, id, attempt.amount, attempt.currency, production, at, attempt.expires]);
      return { attempt, create: true };
    });
  }
  async function checkout(account, id) {
    customer(account, id);
    const { production } = client.configuration();
    let prepared = await prepare(account, id, production);
    if (!prepared.create && (!prepared.attempt.redirect_url || now() >= prepared.attempt.expires)) {
      const checked = await reconcile(prepared.attempt);
      prepared = { attempt: checked.attempt, create: false };
      if (checked.status === 'paid') fail(409, 'Tagihan sudah lunas.');
      if (checked.attempt.closed !== null) prepared = await prepare(account, id, production);
      else if (now() >= checked.attempt.expires) fail(409, 'Pembayaran masih diproses. Periksa status kembali.');
      else if (!checked.attempt.redirect_url) {
        prepared = await db.transaction(async tx => {
          payable(await owned(tx, account, id));
          const current = await openAttempt(tx, id);
          if (!current) fail(409, 'Status pembayaran berubah. Periksa status kembali.');
          if (current.redirect_url) return { attempt: current, create: false };
          if (now() - current.creation_started < 30000 || checked.status !== 'pending')
            fail(409, 'Pembuatan pembayaran masih diproses. Periksa status sebelum mencoba lagi.');
          // Retrying the exact order cannot introduce another payable order. Never mint
          // a fresh order after an ambiguous network failure or a Core status 404.
          const at = now();
          await tx.query("UPDATE midtrans_attempts SET creation_started=$1,status='creating',updated=$1 WHERE order_id=$2", [at, current.order_id]);
          return { attempt: { ...current, creation_started: at }, create: true };
        });
      }
    }
    const attempt = prepared.attempt;
    if (!prepared.create) return { redirect_url: validateMidtransRedirect(attempt.redirect_url, attempt.is_production) };
    let redirect;
    try { redirect = await client.create(attempt); }
    catch (error) {
      await db.transaction(tx => tx.query("UPDATE midtrans_attempts SET status='unknown',updated=$1 WHERE order_id=$2 AND closed IS NULL AND redirect_url IS NULL AND creation_started=$3", [now(), attempt.order_id, attempt.creation_started]));
      throw error;
    }
    return db.transaction(async tx => {
      const current = await one(tx, 'SELECT * FROM midtrans_attempts WHERE order_id=$1', [attempt.order_id]);
      if (current.closed !== null || current.creation_started !== attempt.creation_started) fail(409, 'Status pembayaran berubah. Periksa status kembali.');
      const redirectUrl = validateMidtransRedirect(redirect, attempt.is_production);
      await tx.query("UPDATE midtrans_attempts SET redirect_url=$1,status='pending',updated=$2 WHERE order_id=$3", [redirectUrl, now(), attempt.order_id]);
      return { redirect_url: redirectUrl };
    });
  }
  async function status(account, id) {
    customer(account, id);
    const state = await db.transaction(async tx => {
      const invoice = await owned(tx, account, id);
      return { invoice, attempt: await openAttempt(tx, id) };
    });
    if (state.invoice.method) return { status: 'paid' };
    if (state.attempt) return { status: (await reconcile(state.attempt)).status };
    const previous = await one(db, 'SELECT status FROM midtrans_attempts WHERE reservation=$1 ORDER BY created DESC LIMIT 1', [id]);
    return { status: previous ? 'failed' : 'unpaid' };
  }
  async function reconcileForStaff(account, id) {
    if (account?.role !== 'staff') fail(403, 'Hanya resepsionis dapat memproses tagihan.');
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) fail(400, 'Kunjungan tidak valid.');
    const attempt = await openAttempt(db, id);
    if (attempt) await reconcile(attempt);
  }
  async function notification(data) {
    if (typeof data?.order_id !== 'string' || !orderPattern.test(data.order_id)) fail(400, 'Order pembayaran tidak valid.');
    const attempt = await one(db, 'SELECT * FROM midtrans_attempts WHERE order_id=$1', [data.order_id]);
    if (!attempt) fail(404, 'Order pembayaran tidak ditemukan.');
    return { status: (await reconcile(attempt)).status };
  }
  return { checkout, status, notification, reconcileForStaff };
}
