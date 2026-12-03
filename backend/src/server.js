'use strict';
const path = require('path');
const express = require('express');
const config = require('./config');
const { pool, migrate, seed, waitForDb } = require('./db');
const { createOrder, expireOrders, isDeviceOnline, AppError } = require('./orders');
const { submitCode, ingestNotification } = require('./matching');
const { deviceAuth, adminAuth } = require('./auth');
const adminRouter = require('./admin');
const { getSettings, getQrImage } = require('./settings');

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', 1);
app.use(express.json({ limit: '64kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

// --- Limitador simple en memoria (por IP) ---
const buckets = new Map();
function rateLimit(name, max, windowMs) {
  return (req, res, next) => {
    const key = `${name}:${req.ip}`;
    const now = Date.now();
    const b = buckets.get(key) || { n: 0, reset: now + windowMs };
    if (now > b.reset) { b.n = 0; b.reset = now + windowMs; }
    b.n += 1;
    buckets.set(key, b);
    if (b.n > max) return res.status(429).json({ error: 'Demasiadas solicitudes, espera un momento' });
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now > b.reset) buckets.delete(k); }, 60000).unref();

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function publicOrder(o) {
  return {
    number: o.id,
    token: o.public_token,
    status: o.status,
    product: o.product_name,
    quantity: o.quantity,
    customerName: o.customer_name,
    listPriceCents: o.list_price_cents,
    amountCents: o.amount_cents,
    discountCents: o.discount_cents,
    createdAt: o.created_at,
    expiresAt: o.expires_at,
    graceUntil: o.grace_until,
    paidAt: o.paid_at,
    paidAmountCents: o.paid_amount_cents,
    codeSubmitted: !!o.submitted_code,
    attemptsLeft: Math.max(0, config.maxCodeAttempts - o.code_attempts),
  };
}

// ---------------- API pública ----------------
app.get('/api/config', wrap(async (_req, res) => {
  const d = await isDeviceOnline();
  const st = await getSettings();
  res.json({
    storeName: st.storeName,
    yapePhone: st.yapePhone,
    yapeHolder: st.yapeHolder,
    supportWhatsapp: st.supportWhatsapp,
    qrUrl: st.qrUrl,
    orderTtlMin: config.orderTtlMin,
    paymentsAvailable: !config.requireDeviceOnline || d.online,
  });
}));

app.get('/api/products', wrap(async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT id, name, description, price_cents, image_url FROM products WHERE active ORDER BY id');
  res.json(rows);
}));

app.post('/api/orders', rateLimit('order', config.rateOrders, 10 * 60 * 1000), wrap(async (req, res) => {
  const b = req.body || {};
  const order = await createOrder({
    productId: parseInt(b.productId, 10),
    quantity: b.quantity,
    customerName: b.customerName,
    customerPhone: b.customerPhone,
    customerNote: b.customerNote,
  });
  res.status(201).json(publicOrder(order));
}));

app.get('/api/orders/:token', wrap(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE public_token = $1', [req.params.token]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido no encontrado' });
  const o = rows[0];
  const t = await pool.query(
    `SELECT id, status, resolution, created_at FROM support_tickets WHERE order_id = $1 ORDER BY id DESC LIMIT 1`, [o.id]);
  res.json({ ...publicOrder(o), ticket: t.rows[0] || null, serverTime: new Date().toISOString() });
}));

function parseSoles(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).replace(',', '.').replace(/[^\d.]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new AppError(400, 'bad_amount', 'Monto inválido');
  return Math.round(parseFloat(s) * 100);
}

app.post('/api/orders/:token/code', rateLimit('code', config.rateCodes, 10 * 60 * 1000), wrap(async (req, res) => {
  const declared = parseSoles(req.body && req.body.paidAmount);
  const r = await submitCode(req.params.token, req.body && req.body.code, declared);
  res.json(r);
}));

app.post('/api/orders/:token/support', rateLimit('support', 5, 30 * 60 * 1000), wrap(async (req, res) => {
  const b = req.body || {};
  const { rows } = await pool.query('SELECT * FROM orders WHERE public_token = $1', [req.params.token]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido no encontrado' });
  const o = rows[0];
  if (['paid', 'delivered'].includes(o.status)) return res.json({ result: 'paid' });
  const paid = parseSoles(b.paidAmount);
  const code = /^\d{3}$/.test(String(b.code || '').trim()) ? String(b.code).trim() : null;

  // 1) Antes de molestar a soporte, intentamos resolverlo automáticamente
  if (code) {
    try {
      const r = await submitCode(o.public_token, code, paid && paid !== o.amount_cents ? paid : null);
      if (r.result === 'paid') return res.json({ result: 'paid' });
    } catch (e) { if (!(e instanceof AppError)) throw e; }
  }
  // 2) Ticket para soporte
  const open = await pool.query(`SELECT count(*)::int n FROM support_tickets WHERE order_id = $1 AND status = 'open'`, [o.id]);
  if (open.rows[0].n >= 3) return res.status(429).json({ error: 'Ya tienes solicitudes abiertas; soporte te contactará' });
  await pool.query(
    `INSERT INTO support_tickets (order_id, payer_name, paid_amount_cents, security_code, approx_time, contact, message)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [o.id, String(b.payerName || '').slice(0, 80), paid, code,
      String(b.approxTime || '').slice(0, 40), String(b.contact || '').slice(0, 80), String(b.message || '').slice(0, 500)]);
  res.json({ result: 'ticket_created' });
}));

// ---------------- API del dispositivo (celular) ----------------
app.post('/api/device/notifications', deviceAuth, wrap(async (req, res) => {
  await touchDevice(req);
  const list = Array.isArray(req.body && req.body.notifications) ? req.body.notifications : [req.body];
  const results = [];
  for (const n of list.slice(0, 50)) results.push(await ingestNotification(req.deviceId, n || {}));
  res.json({ ok: true, results });
}));

app.post('/api/device/heartbeat', deviceAuth, wrap(async (req, res) => {
  await touchDevice(req);
  res.json({ ok: true, serverTime: Date.now() });
}));

async function touchDevice(req) {
  await pool.query(
    `INSERT INTO devices (device_id, last_seen_at, app_version, info) VALUES ($1, now(), $2, $3)
     ON CONFLICT (device_id) DO UPDATE SET last_seen_at = now(), app_version = EXCLUDED.app_version, info = EXCLUDED.info`,
    [req.deviceId, String(req.get('X-App-Version') || '').slice(0, 20), String((req.body && req.body.info) || '').slice(0, 200)]);
}

// ---------------- Admin ----------------
// Página y API bajo el mismo prefijo /admin/ para que el navegador reutilice el login.
app.use('/admin/api', adminAuth, adminRouter);
app.get('/admin', adminAuth, (req, res) => {
  if (!req.originalUrl.split('?')[0].endsWith('/')) return res.redirect('/admin/');
  res.sendFile(path.join(__dirname, '..', 'views', 'admin.html'));
});

// ---------------- Estáticos ----------------
app.get('/qr-yape.png', wrap(async (_req, res) => {
  const img = await getQrImage();
  if (!img) return res.status(404).end();
  res.set('Content-Type', img.mime);
  res.set('Cache-Control', 'public, max-age=300');
  res.send(img.data);
}));
app.get('/pedido/:token', (_req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'pedido.html')));
app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html', maxAge: '5m' }));
app.get('/health', wrap(async (_req, res) => { await pool.query('SELECT 1'); res.json({ ok: true }); }));

// ---------------- Errores ----------------
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  if (err instanceof AppError) return res.status(err.status).json({ error: err.message, code: err.code });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' });
  console.error(err);
  res.status(500).json({ error: 'Error interno' });
});

async function start() {
  await waitForDb();
  await migrate();
  if (config.seedDemo) await seed();
  setInterval(() => expireOrders().catch((e) => console.error('expireOrders', e)), 15000).unref();
  await expireOrders();
  return new Promise((resolve) => {
    const server = app.listen(config.port, () => {
      console.log(`Tienda escuchando en :${config.port}`);
      if (!config.deviceSecret) console.warn('⚠ DEVICE_SECRET vacío: el celular no podrá enviar notificaciones');
      if (!config.adminPassword) console.warn('⚠ ADMIN_PASSWORD vacío: el panel admin está deshabilitado');
      resolve(server);
    });
  });
}

if (require.main === module) {
  start().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { app, start };
