const fail = (status, message) => { const error = new Error(message); error.status = status; throw error; };

export function validateMidtransRedirect(value, production) {
  let url;
  try { url = new URL(value); } catch { fail(502, 'Alamat pembayaran Midtrans tidak valid.'); }
  const host = production ? 'app.midtrans.com' : 'app.sandbox.midtrans.com';
  if (typeof value !== 'string' || value.length > 2048 || url.protocol !== 'https:' ||
      url.hostname !== host || url.port || url.username || url.password ||
      !/^\/snap\/v[1-9][0-9]*\/(?:vtweb|redirection)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) || url.hash)
    fail(502, 'Alamat pembayaran Midtrans tidak valid.');
  return url.href;
}

export function createMidtransClient({ env = process.env, fetch: request = globalThis.fetch, timeoutMs = 8000 } = {}) {
  function configuration(expectedProduction) {
    const mode = env.MIDTRANS_IS_PRODUCTION;
    const key = env.MIDTRANS_SERVER_KEY;
    if ((mode !== undefined && mode !== 'false' && mode !== 'true') ||
        typeof key !== 'string' || !key.trim() || key !== key.trim() || /[\s:]/.test(key))
      fail(503, 'Pembayaran online belum dikonfigurasi.');
    const production = mode === 'true';
    if (expectedProduction !== undefined && production !== expectedProduction)
      fail(503, 'Lingkungan pembayaran berbeda; hubungi salon.');
    let notificationUrl;
    if (env.MIDTRANS_NOTIFICATION_URL !== undefined) {
      try { notificationUrl = new URL(env.MIDTRANS_NOTIFICATION_URL); }
      catch { fail(503, 'Alamat notifikasi pembayaran belum dikonfigurasi dengan benar.'); }
      if (notificationUrl.protocol !== 'https:' || notificationUrl.username || notificationUrl.password ||
          notificationUrl.hash || env.MIDTRANS_NOTIFICATION_URL.length > 2048)
        fail(503, 'Alamat notifikasi pembayaran harus menggunakan HTTPS.');
      notificationUrl = notificationUrl.href;
    }
    return { production, authorization: 'Basic ' + Buffer.from(key + ':').toString('base64'), notificationUrl };
  }
  async function call(url, options, production, allowMissing = false) {
    const { authorization } = configuration(production);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await request(url, { ...options, redirect: 'error', signal: controller.signal,
        headers: { Accept: 'application/json', Authorization: authorization, ...options.headers } });
      const data = await response.json();
      if (allowMissing && (response.ok || response.status === 404) && data?.status_code === '404') return null;
      if (!response.ok || !data || typeof data !== 'object' || Array.isArray(data))
        fail(503, 'Midtrans belum dapat memproses pembayaran. Periksa status sebelum mencoba lagi.');
      return data;
    } catch (error) {
      if (error.status) throw error;
      fail(503, 'Midtrans belum dapat dihubungi. Periksa status sebelum mencoba lagi.');
    } finally { clearTimeout(timer); }
  }
  return {
    configuration,
    async create(attempt) {
      const { notificationUrl } = configuration(attempt.is_production);
      const origin = attempt.is_production ? 'https://app.midtrans.com' : 'https://app.sandbox.midtrans.com';
      const start = new Date(attempt.created + 7 * 3600000).toISOString().slice(0, 19).replace('T', ' ') + ' +0700';
      const result = await call(origin + '/snap/v1/transactions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': attempt.order_id,
          ...(notificationUrl ? { 'X-Override-Notification': notificationUrl } : {}) },
        body: JSON.stringify({ transaction_details: { order_id: attempt.order_id, gross_amount: attempt.amount },
          credit_card: { secure: true }, expiry: { start_time: start, unit: 'minutes', duration: 60 } }),
      }, attempt.is_production);
      return validateMidtransRedirect(result.redirect_url, attempt.is_production);
    },
    status(attempt) {
      const origin = attempt.is_production ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
      return call(origin + '/v2/' + encodeURIComponent(attempt.order_id) + '/status', { method: 'GET' }, attempt.is_production, true);
    },
  };
}
