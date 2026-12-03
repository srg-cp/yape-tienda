'use strict';
const crypto = require('crypto');
const config = require('./config');
const { pool, tx, audit } = require('./db');

class AppError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** Los dispositivos cuyo id empieza con "simulador" son de prueba. */
const isTestDevice = (id) => String(id || '').toLowerCase().startsWith('simulador');

/**
 * ¿Hay un celular escuchando?
 *  - Si alguna vez se conectó un celular REAL, solo cuentan los celulares reales
 *    (el simulador nunca "tapa" a un celular real caído).
 *  - Si todavía no se conectó ningún celular real (fase de pruebas), cuenta el simulador.
 */
async function isDeviceOnline() {
  const { rows } = await pool.query(
    `SELECT
       max(last_seen_at) FILTER (WHERE lower(device_id) NOT LIKE 'simulador%') AS real_last,
       max(last_seen_at) FILTER (WHERE lower(device_id) LIKE 'simulador%') AS sim_last
     FROM devices`);
  const { real_last: realLast, sim_last: simLast } = rows[0];
  const fresh = (t) => t && (Date.now() - new Date(t).getTime()) / 1000 <= config.deviceStaleSec;
  if (realLast) return { online: !!fresh(realLast), lastSeen: realLast, mode: 'real' };
  if (simLast) return { online: !!fresh(simLast), lastSeen: simLast, mode: 'simulador' };
  return { online: false, lastSeen: null, mode: 'ninguno' };
}

/**
 * Crea un pedido y le reserva un monto ÚNICO.
 * La unicidad la garantiza la PRIMARY KEY de amount_locks: si dos pedidos
 * simultáneos eligen el mismo monto, uno falla con 23505 y se reintenta.
 */
async function createOrder({ productId, quantity = 1, customerName, customerPhone = '', customerNote = '' }) {
  customerName = String(customerName || '').trim().slice(0, 80);
  customerPhone = String(customerPhone || '').trim().slice(0, 20);
  customerNote = String(customerNote || '').trim().slice(0, 300);
  quantity = parseInt(quantity, 10) || 1;
  if (!customerName) throw new AppError(400, 'name_required', 'Ingresa tu nombre');
  if (quantity < 1 || quantity > 20) throw new AppError(400, 'bad_quantity', 'Cantidad inválida');

  if (config.requireDeviceOnline) {
    const d = await isDeviceOnline();
    if (!d.online) {
      throw new AppError(503, 'device_offline',
        'Los pagos con Yape no están disponibles en este momento. Intenta en unos minutos.');
    }
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await tx(async (c) => {
        await c.query('DELETE FROM amount_locks WHERE release_at < now()');
        const p = await c.query('SELECT * FROM products WHERE id = $1 AND active', [productId]);
        if (!p.rows.length) throw new AppError(404, 'product_not_found', 'Producto no disponible');
        const product = p.rows[0];
        const listCents = product.price_cents * quantity;
        // Serializa la asignación de montos (es rapidísima) para evitar choques.
        // La PRIMARY KEY de amount_locks sigue siendo la garantía final.
        await c.query('SELECT pg_advisory_xact_lock(777002)');

        // Montos que NO se pueden usar:
        //  - los reservados por otros pedidos
        //  - cualquier precio de lista de productos activos (para que un pago
        //    "de costumbre" por el precio normal nunca coincida con un pedido)
        const lo = listCents - config.maxOffset;
        const hi = listCents - config.minOffset;
        const taken = await c.query(
          'SELECT amount_cents FROM amount_locks WHERE amount_cents BETWEEN $1 AND $2', [lo, hi]);
        const prices = await c.query('SELECT price_cents FROM products WHERE active');
        const blocked = new Set([
          ...taken.rows.map((r) => r.amount_cents),
          ...prices.rows.map((r) => r.price_cents),
        ]);

        const free = [];
        for (let off = config.minOffset; off <= config.maxOffset; off++) {
          const a = listCents - off;
          if (a > 0 && !blocked.has(a)) free.push(a);
        }
        if (!free.length) {
          throw new AppError(503, 'no_amount_available',
            'Hay muchos pedidos en curso para este producto. Intenta en unos minutos.');
        }
        // Se elige al azar entre los primeros libres: descuento pequeño y poco predecible
        const pool5 = free.slice(0, Math.max(1, config.pickAmong));
        const amount = pool5[crypto.randomInt(pool5.length)];

        const token = crypto.randomBytes(18).toString('base64url');
        const ins = await c.query(
          `INSERT INTO orders (public_token, product_id, product_name, quantity, customer_name,
             customer_phone, customer_note, list_price_cents, amount_cents, discount_cents,
             expires_at, grace_until)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
             now() + make_interval(mins => $11::int),
             now() + make_interval(mins => $11::int + $12::int))
           RETURNING *`,
          [token, product.id, product.name, quantity, customerName, customerPhone, customerNote,
            listCents, amount, listCents - amount, config.orderTtlMin, config.graceMin]
        );
        const order = ins.rows[0];
        await c.query(
          `INSERT INTO amount_locks (amount_cents, order_id, release_at)
           VALUES ($1, $2, $3::timestamptz + make_interval(mins => $4::int))`,
          [amount, order.id, order.grace_until, config.cooldownMin]
        );
        await audit(c, 'cliente', 'order_created', { order_id: order.id, amount_cents: amount });
        return order;
      });
    } catch (err) {
      if (err.code === '23505' && attempt < 7) continue; // otro pedido tomó el mismo monto: reintentar
      throw err;
    }
  }
  throw new AppError(503, 'busy', 'Sistema ocupado, intenta de nuevo');
}

async function expireOrders() {
  await pool.query(
    `UPDATE orders SET status = 'expired' WHERE status = 'pending' AND expires_at < now()`);
  await pool.query('DELETE FROM amount_locks WHERE release_at < now()');
}

module.exports = { createOrder, expireOrders, isDeviceOnline, isTestDevice, AppError };
