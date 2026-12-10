// Only allow Midtrans-hosted Snap Checkout pages, never a caller-provided URL.
export function paymentRedirect(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Tautan pembayaran tidak valid.');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !['app.sandbox.midtrans.com', 'app.midtrans.com'].includes(url.hostname) ||
      !url.pathname.startsWith('/snap/')) {
    throw new Error('Tautan pembayaran tidak valid.');
  }
  return url.href;
}

export function paymentStatusText(status: string): string {
  switch (status) {
    case 'paid': case 'PAID':
      return 'Pembayaran sudah diverifikasi. Memuat ulang tagihan…';
    case 'pending': case 'PENDING':
      return 'Pembayaran belum selesai. Jika sudah membayar, tunggu sebentar lalu periksa lagi.';
    case 'expire': case 'expired': case 'EXPIRED':
      return 'Transaksi kedaluwarsa. Kamu bisa membuat pembayaran baru.';
    case 'cancel': case 'cancelled': case 'CANCELLED':
      return 'Transaksi dibatalkan. Kamu bisa membuat pembayaran baru.';
    case 'deny': case 'denied': case 'DENIED':
      return 'Pembayaran ditolak. Silakan coba lagi atau hubungi resepsionis.';
    case 'failed':
      return 'Transaksi tidak berhasil atau sudah berakhir. Silakan coba lagi atau hubungi resepsionis.';
    case 'unpaid': case 'none': case 'NONE':
      return 'Belum ada transaksi pembayaran online.';
    default:
      return 'Pembayaran belum terverifikasi. Periksa lagi atau hubungi resepsionis.';
  }
}
