import { useState } from 'react';
import { api, errorMessage } from '../api';
import { paymentRedirect, paymentStatusText } from '../midtrans-payment';
import { Notice } from './ui';

export function MidtransPayment({ id, onRefresh }: { id: string; onRefresh: () => Promise<void> }) {
  const [busy, setBusy] = useState<'checkout' | 'status' | null>(null);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);

  async function checkout() {
    if (busy) return;
    setBusy('checkout');
    setMessage('');
    setFailed(false);
    try {
      const result = await api<{ redirect_url: string }>('/payments/midtrans/checkout', { id });
      window.location.assign(paymentRedirect(result.redirect_url));
    } catch (error) {
      setFailed(true);
      setMessage(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  async function refresh() {
    if (busy) return;
    setBusy('status');
    setMessage('');
    setFailed(false);
    try {
      const result = await api<{ status: string }>('/payments/midtrans/status?' + new URLSearchParams({ id }));
      setMessage(paymentStatusText(result.status));
      await onRefresh();
    } catch (error) {
      setFailed(true);
      setMessage(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="m-form">
      <p className="m-muted">Bayar melalui halaman Midtrans. Setelah membayar, kembali ke halaman ini dan periksa status. Menutup halaman pembayaran tidak membatalkan transaksi.</p>
      <div className="m-actions">
        <button type="button" className="m-primary" disabled={busy !== null} onClick={() => void checkout()}>
          {busy === 'checkout' ? 'Menyiapkan pembayaran…' : 'Bayar online via Midtrans'}
        </button>
        <button type="button" className="m-secondary" disabled={busy !== null} onClick={() => void refresh()}>
          {busy === 'status' ? 'Memeriksa…' : 'Periksa status pembayaran'}
        </button>
      </div>
      <Notice text={message} tone={failed ? 'error' : 'info'} />
    </div>
  );
}
