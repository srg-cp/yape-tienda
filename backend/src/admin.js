'use strict';
const express = require('express');
const config = require('./config');
const { pool, audit } = require('./db');
const { manualAssign, ingestNotification } = require('./matching');
const { isDeviceOnline, AppError } = require('./orders');
const { getSettings, saveSettings, saveQr, deleteQr } = require('./settings');

const r = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const id = (v) => { const n = parseInt(v, 10); if (!(n > 0)) throw new AppError(400, 'bad_id', 'ID inválido'); return n; };

r.get('/summary', wrap(async (_req, res) => {
  const q = async (sql, args = []) => (await pool.query(sql, args)).rows[0].n;
  const devices = (await pool.query('SELECT * FROM devices ORDER BY last_seen_at DESC')).rows;
  res.json({
    device: await isDeviceOnline(),
    devices,
    deviceStaleSec: config.deviceStaleSec,
    pending: await q(`SELECT count(*)::int n FROM orders WHERE status = 'pending'`),
    toDeliver: await q(`SELECT count(*)::int n FROM orders WHERE status = 'paid'`),
    openTickets: await q(`SELECT count(*)::int n FROM support_tickets WHERE status = 'open'`),
    unassignedPayments: await q(`SELECT count(*)::int n FROM payments WHERE status = 'unassigned'`),
    todayPaidCents: await q(`SELECT coalesce(sum(paid_amount_cents),0)::int n FROM orders
                              WHERE NOT is_test AND paid_at >= date_trunc('day', now() AT TIME ZONE 'America/Lima') AT TIME ZONE 'America/Lima'`),
    simulatorEnabled: config.simulatorEnabled,
  });
}));

r.get('/orders', wrap(async (req, res) => {
  const status = String(req.query.status || '');
  const args = [];
  let where = '';
  if (status) { args.push(status.split(',')); where = 'WHERE o.status = ANY($1)'; }
  const { rows } = await pool.query(
    `SELECT o.*, p.sender_name AS payer_name, p.security_code AS payer_code
       FROM orders o LEFT JOIN payments p ON p.id = o.payment_id
       ${where} ORDER BY o.id DESC LIMIT 300`, args);
  res.json(rows);
}));

r.post('/orders/:id/deliver', wrap(async (req, res) => {
  const u = await pool.query(
    `UPDATE orders SET status = 'delivered', delivered_at = now() WHERE id = $1 AND status = 'paid'`, [id(req.params.id)]);
  if (!u.rowCount) throw new AppError(409, 'bad_state', 'Solo se entregan pedidos pagados');
  await audit(null, `admin:${req.adminUser}`, 'order_delivered', { order_id: id(req.params.id) });
  res.json({ ok: true });
}));

r.post('/orders/:id/cancel', wrap(async (req, res) => {
  const u = await pool.query(
    `UPDATE orders SET status = 'cancelled' WHERE id = $1 AND status IN ('pending','expired')`, [id(req.params.id)]);
  if (!u.rowCount) throw new AppError(409, 'bad_state', 'Solo se cancelan pedidos sin pagar');
  // El monto sigue reservado hasta su release_at para evitar confusiones con pagos tardíos.
  await audit(null, `admin:${req.adminUser}`, 'order_cancelled', { order_id: id(req.params.id) });
  res.json({ ok: true });
}));

r.post('/orders/:id/assign', wrap(async (req, res) => {
  await manualAssign(id(req.params.id), id(req.body.paymentId), req.adminUser, req.body.ticketId ? id(req.body.ticketId) : null);
  res.json({ ok: true });
}));

r.get('/payments', wrap(async (req, res) => {
  const status = String(req.query.status || '');
  const args = [];
  let where = '';
  if (status) { args.push(status.split(',')); where = 'WHERE p.status = ANY($1)'; }
  const { rows } = await pool.query(
    `SELECT p.*, o.customer_name, o.public_token FROM payments p
       LEFT JOIN orders o ON o.id = p.order_id ${where} ORDER BY p.id DESC LIMIT 300`, args);
  res.json(rows);
}));

r.post('/payments/:id/status', wrap(async (req, res) => {
  const to = String(req.body.status || '');
  const allowed = { refund_pending: ['unassigned'], refunded: ['unassigned', 'refund_pending'], unassigned: ['refund_pending'] };
  if (!allowed[to]) throw new AppError(400, 'bad_status', 'Estado inválido');
  const u = await pool.query(
    `UPDATE payments SET status = $2, note = $3 WHERE id = $1 AND status = ANY($4) AND order_id IS NULL`,
    [id(req.params.id), to, String(req.body.note || '').slice(0, 300), allowed[to]]);
  if (!u.rowCount) throw new AppError(409, 'bad_state', 'No se puede cambiar el estado de ese pago');
  await audit(null, `admin:${req.adminUser}`, 'payment_status', { payment_id: id(req.params.id), to });
  res.json({ ok: true });
}));

r.get('/tickets', wrap(async (req, res) => {
  const status = String(req.query.status || 'open');
  const { rows } = await pool.query(
    `SELECT t.*, o.id AS order_number, o.customer_name, o.customer_phone, o.amount_cents, o.list_price_cents,
            o.status AS order_status, o.created_at AS order_created_at, o.grace_until, o.product_name
       FROM support_tickets t JOIN orders o ON o.id = t.order_id
      WHERE ($1 = 'all' OR t.status = $1) ORDER BY t.id DESC LIMIT 200`, [status]);
  res.json(rows);
}));

// Pagos candidatos para un ticket: sin asignar, en una ventana amplia alrededor del pedido
r.get('/tickets/:id/candidates', wrap(async (req, res) => {
  const t = await pool.query(
    `SELECT t.*, o.created_at AS oc, o.grace_until AS og, o.amount_cents FROM support_tickets t
       JOIN orders o ON o.id = t.order_id WHERE t.id = $1`, [id(req.params.id)]);
  if (!t.rows.length) throw new AppError(404, 'not_found', 'Ticket no encontrado');
  const tk = t.rows[0];
  const { rows } = await pool.query(
    `SELECT p.*,
            (p.security_code IS NOT NULL AND p.security_code = $3) AS code_match,
            (p.amount_cents = $4) AS amount_match,
            (p.amount_cents = $5) AS declared_amount_match
       FROM payments p
      WHERE p.status = 'unassigned'
        AND p.posted_at BETWEEN $1::timestamptz - interval '30 minutes' AND $2::timestamptz + interval '6 hours'
      ORDER BY code_match DESC, amount_match DESC, declared_amount_match DESC, p.posted_at
      LIMIT 50`,
    [tk.oc, tk.og, tk.security_code, tk.amount_cents, tk.paid_amount_cents]);
  res.json(rows);
}));

r.post('/tickets/:id/reject', wrap(async (req, res) => {
  const u = await pool.query(
    `UPDATE support_tickets SET status = 'rejected', resolved_at = now(), resolution = $2
      WHERE id = $1 AND status = 'open'`, [id(req.params.id), String(req.body.resolution || 'Rechazado').slice(0, 300)]);
  if (!u.rowCount) throw new AppError(409, 'bad_state', 'Ticket no está abierto');
  await audit(null, `admin:${req.adminUser}`, 'ticket_rejected', { ticket_id: id(req.params.id) });
  res.json({ ok: true });
}));

r.get('/notifications', wrap(async (_req, res) => {
  const { rows } = await pool.query('SELECT * FROM raw_notifications ORDER BY id DESC LIMIT 200');
  res.json(rows);
}));

r.get('/audit', wrap(async (_req, res) => {
  const { rows } = await pool.query('SELECT * FROM audit_log ORDER BY id DESC LIMIT 300');
  res.json(rows);
}));

// ---- Ajustes de la tienda (número Yape, titular, QR, WhatsApp) ----
r.get('/settings', wrap(async (_req, res) => {
  const st = await getSettings();
  const real = await pool.query(
    `SELECT count(*)::int n FROM payments WHERE NOT is_test`);
  const unparsed = await pool.query(
    `SELECT count(*)::int n FROM raw_notifications WHERE parse_result = 'unparsed' AND lower(device_id) NOT LIKE 'simulador%'`);
  res.json({ ...st, device: await isDeviceOnline(), realPayments: real.rows[0].n, unparsedReal: unparsed.rows[0].n });
}));
r.put('/settings', wrap(async (req, res) => {
  const b = req.body || {};
  if (b.yapePhone !== undefined && b.yapePhone !== '' && !/^[\d\s+-]{6,20}$/.test(String(b.yapePhone))) {
    throw new AppError(400, 'bad_phone', 'Número de Yape inválido');
  }
  if (b.supportWhatsapp !== undefined && b.supportWhatsapp !== '' && !/^\d{8,15}$/.test(String(b.supportWhatsapp))) {
    throw new AppError(400, 'bad_wa', 'WhatsApp: solo dígitos con código de país, ej. 51987654321');
  }
  await saveSettings(b);
  await audit(null, `admin:${req.adminUser}`, 'settings_updated', { keys: Object.keys(b) });
  res.json({ ok: true });
}));
r.post('/settings/qr', express.raw({ type: ['image/png', 'image/jpeg', 'image/webp'], limit: '3mb' }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || req.body.length < 100) throw new AppError(400, 'bad_image', 'Sube una imagen PNG, JPG o WEBP (máx. 3 MB)');
  await saveQr(req.get('Content-Type').split(';')[0], req.body);
  await audit(null, `admin:${req.adminUser}`, 'qr_updated', { bytes: req.body.length });
  res.json({ ok: true });
}));
r.delete('/settings/qr', wrap(async (req, res) => {
  await deleteQr();
  await audit(null, `admin:${req.adminUser}`, 'qr_deleted', {});
  res.json({ ok: true });
}));

// ---- Productos ----
r.get('/products', wrap(async (_req, res) => {
  res.json((await pool.query('SELECT * FROM products ORDER BY id')).rows);
}));
function productInput(b) {
  const name = String(b.name || '').trim().slice(0, 100);
  const price = Math.round(parseFloat(String(b.price || '').replace(',', '.')) * 100);
  if (!name) throw new AppError(400, 'bad_name', 'Nombre requerido');
  if (!(price >= 200)) throw new AppError(400, 'bad_price', 'Precio mínimo S/ 2.00');
  return [name, String(b.description || '').slice(0, 500), price, String(b.image_url || '').slice(0, 500), b.active !== false];
}
r.post('/products', wrap(async (req, res) => {
  const v = productInput(req.body || {});
  const { rows } = await pool.query(
    'INSERT INTO products (name, description, price_cents, image_url, active) VALUES ($1,$2,$3,$4,$5) RETURNING *', v);
  res.status(201).json(rows[0]);
}));
r.put('/products/:id', wrap(async (req, res) => {
  const v = productInput(req.body || {});
  const { rows } = await pool.query(
    'UPDATE products SET name=$1, description=$2, price_cents=$3, image_url=$4, active=$5 WHERE id=$6 RETURNING *',
    [...v, id(req.params.id)]);
  if (!rows.length) throw new AppError(404, 'not_found', 'Producto no encontrado');
  res.json(rows[0]);
}));

// ---- Reporte mensual para el contador ----
r.get('/report.csv', wrap(async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? req.query.month : new Date().toISOString().slice(0, 7);
  const { rows } = await pool.query(
    `SELECT o.id, to_char(o.paid_at AT TIME ZONE 'America/Lima', 'YYYY-MM-DD HH24:MI') AS fecha_pago,
            o.customer_name, o.product_name, o.quantity, o.list_price_cents, o.discount_cents,
            o.amount_cents, o.paid_amount_cents, p.sender_name, p.security_code, o.confirmed_by
       FROM orders o JOIN payments p ON p.id = o.payment_id
      WHERE o.status IN ('paid','delivered') AND NOT o.is_test
        AND to_char(o.paid_at AT TIME ZONE 'America/Lima', 'YYYY-MM') = $1
      ORDER BY o.paid_at`, [month]);
  const s = (c) => (c / 100).toFixed(2);
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ['pedido,fecha_pago,cliente,producto,cantidad,precio_lista,descuento,monto_asignado,monto_cobrado,pagador_yape,cod_seguridad,confirmado_por'];
  for (const x of rows) {
    lines.push([x.id, x.fecha_pago, esc(x.customer_name), esc(x.product_name), x.quantity, s(x.list_price_cents),
      s(x.discount_cents), s(x.amount_cents), s(x.paid_amount_cents), esc(x.sender_name), x.security_code || '', x.confirmed_by].join(','));
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="ventas-${month}.csv"`);
  res.send('﻿' + lines.join('\n'));
}));

// ---- Simulador (solo para pruebas) ----
r.post('/simulate', wrap(async (req, res) => {
  if (!config.simulatorEnabled) throw new AppError(403, 'disabled', 'Simulador deshabilitado (SIMULATOR_ENABLED=false)');
  const b = req.body || {};
  const amount = String(b.amount || '').replace(',', '.');
  const name = String(b.sender || 'Cliente Prueba').slice(0, 60);
  const code = /^\d{3}$/.test(String(b.code || '')) ? String(b.code) : null;
  const text = `Yape! ${name} te envió un pago por S/ ${amount}.${code ? ` El cód. de seguridad es: ${code}` : ''}`;
  await pool.query(
    `INSERT INTO devices (device_id, last_seen_at, info) VALUES ('simulador', now(), 'simulador admin')
     ON CONFLICT (device_id) DO UPDATE SET last_seen_at = now()`);
  const out = await ingestNotification('simulador', {
    package: config.allowedPackages[0], key: `sim-${Date.now()}-${Math.random()}`,
    title: 'Confirmación de Pago', text, bigText: text, postedAt: Date.now(),
  });
  res.json({ text, ...out });
}));

r.post('/simulate/heartbeat', wrap(async (_req, res) => {
  if (!config.simulatorEnabled) throw new AppError(403, 'disabled', 'Simulador deshabilitado');
  await pool.query(
    `INSERT INTO devices (device_id, last_seen_at, info) VALUES ('simulador', now(), 'simulador admin')
     ON CONFLICT (device_id) DO UPDATE SET last_seen_at = now()`);
  res.json({ ok: true });
}));

module.exports = r;
