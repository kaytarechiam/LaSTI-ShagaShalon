import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentRedirect, paymentStatusText } from '../../prototype/reservation-react/src/midtrans-payment.ts';

test('Snap redirect permits only official HTTPS checkout hosts', () => {
  for (const host of ['app.sandbox.midtrans.com', 'app.midtrans.com']) {
    const url = `https://${host}/snap/v4/redirection/test-token`;
    assert.equal(paymentRedirect(url), url);
  }
  for (const value of [undefined, null, 42, '', '/login', 'javascript:alert(1)',
    'http://app.sandbox.midtrans.com/snap/token',
    'https://app.sandbox.midtrans.com.evil.example/snap/token',
    'https://evil.example/snap/token',
    'https://app.sandbox.midtrans.com@evil.example/snap/token',
    'https://user:password@app.sandbox.midtrans.com/snap/token',
    'https://app.sandbox.midtrans.com:8443/snap/token',
    'https://app.sandbox.midtrans.com/other/token',
    'https://app.sandbox.midtrans.com/snap/../other/token']) {
    assert.throws(() => paymentRedirect(value));
  }
});

test('only backend paid state displays verified payment text', () => {
  assert.match(paymentStatusText('paid'), /sudah diverifikasi/);
  for (const status of ['pending', 'failed', 'unpaid', 'unknown', 'success', 'settlement', 'capture']) {
    assert.doesNotMatch(paymentStatusText(status), /sudah diverifikasi/);
  }
  assert.match(paymentStatusText('pending'), /belum selesai/);
  assert.match(paymentStatusText('failed'), /tidak berhasil/);
  assert.match(paymentStatusText('unpaid'), /Belum ada transaksi/);
});
