'use strict';
/**
 * REGLA DE ORO: un pago solo se asigna automáticamente cuando la evidencia es
 * inequívoca. Ante cualquier duda, el pago queda retenido y va a soporte.
 *
 * Confirmación automática requiere TODO esto:
 *   - código de seguridad (3 dígitos) ingresado por el cliente == código del pago
 *   - monto del pago == monto único del pedido
 *       (o, si el cliente declaró haber pagado otro monto: monto del pago ==
 *        monto declarado, mayor al del pedido y que no sea el monto reservado
 *        por otro pedido)
 *   - hora del pago dentro de la ventana del pedido
 *   - el pago no está asignado a nadie
 *   - existe EXACTAMENTE un pago candidato
 */
const crypto = require('crypto');
const config = require('./config');
const { pool, tx, audit } = require('./db');
const { parseYapeNotification } = require('./parser');
const { AppError, isTestDevice } = require('./orders');

const OPEN_STATUSES = ['pending', 'expired'];

async function assignPayment(c, order, payment, confirmedBy, actor) {
  const up = await c.query(
    `UPDATE payments SET status = 'assigned', order_id = $1, assigned_at = now()
      WHERE id = $2 AND status = 'unassigned' AND order_id IS NULL`,
    [order.id, payment.id]);
  if (up.rowCount !== 1) throw new AppError(409, 'payment_taken', 'El pago ya fue asignado');
  const uo = await c.query(
    `UPDATE orders SET status = 'paid', paid_at = now(), paid_amount_cents = $1,
            payment_id = $2, confirmed_by = $3, is_test = $6
      WHERE id = $4 AND status = ANY($5) AND payment_id IS NULL`,
    [payment.amount_cents, payment.id, confirmedBy, order.id, OPEN_STATUSES, !!payment.is_test]);
  if (uo.rowCount !== 1) throw new AppError(409, 'order_not_open', 'El pedido ya no está abierto');
  await audit(c, actor, 'payment_assigned', {
    order_id: order.id, payment_id: payment.id, confirmed_by: confirmedBy,
    order_amount: order.amount_cents, paid_amount: payment.amount_cents,
  });
}

/**
 * Intenta casar un pedido (ya bloqueado con FOR UPDATE en la transacción `c`).
 * @returns 'paid' | 'waiting' | 'ambiguous'
 */
async function tryMatch(c, order) {
  if (!order.submitted_code) return 'waiting';
  if (new Date(order.grace_until) < new Date()) return 'waiting';

  const windowArgs = [order.created_at, order.grace_until];

  // 1) Camino exacto: monto único + código
  const exact = await c.query(
    `SELECT * FROM payments
      WHERE status = 'unassigned' AND security_code = $1 AND amount_cents = $2
        AND posted_at BETWEEN $3::timestamptz - interval '2 minutes' AND $4
      ORDER BY id FOR UPDATE`,
    [order.submitted_code, order.amount_cents, ...windowArgs]);
  if (exact.rows.length === 1) {
    await assignPayment(c, order, exact.rows[0], 'auto', 'sistema');
    return 'paid';
  }
  if (exact.rows.length > 1) return 'ambiguous';

  // 2) Camino "pagué otro monto": solo si el cliente declaró cuánto pagó
  const declared = order.submitted_amount_cents;
  if (declared && declared !== order.amount_cents) {
    if (declared < order.amount_cents) return 'waiting'; // pagó menos: siempre soporte
    const diff = await c.query(
      `SELECT p.* FROM payments p
        WHERE p.status = 'unassigned' AND p.security_code = $1 AND p.amount_cents = $2
          AND p.posted_at BETWEEN $3::timestamptz - interval '2 minutes' AND $4
          AND NOT EXISTS (SELECT 1 FROM amount_locks l
                           WHERE l.amount_cents = p.amount_cents AND l.order_id <> $5)
        ORDER BY p.id FOR UPDATE OF p`,
      [order.submitted_code, declared, ...windowArgs, order.id]);
    if (diff.rows.length === 1) {
      await assignPayment(c, order, diff.rows[0], 'auto_diff', 'sistema');
      return 'paid';
    }
    if (diff.rows.length > 1) return 'ambiguous';
  }
  return 'waiting';
}

/** El cliente ingresa el código de seguridad (y opcionalmente el monto que pagó). */
async function submitCode(token, code, declaredAmountCents = null) {
  code = String(code || '').trim();
  if (!/^\d{3}$/.test(code)) throw new AppError(400, 'bad_code', 'El código de seguridad tiene 3 dígitos');
  if (declaredAmountCents !== null && (!Number.isInteger(declaredAmountCents) || declaredAmountCents <= 0)) {
    throw new AppError(400, 'bad_amount', 'Monto inválido');
  }
  return tx(async (c) => {
    const r = await c.query('SELECT * FROM orders WHERE public_token = $1 FOR UPDATE', [token]);
    if (!r.rows.length) throw new AppError(404, 'order_not_found', 'Pedido no encontrado');
    const order = r.rows[0];
    if (['paid', 'delivered'].includes(order.status)) return { result: 'paid' };
    if (order.status === 'cancelled') throw new AppError(409, 'cancelled', 'El pedido fue cancelado');
    if (new Date(order.grace_until) < new Date()) return { result: 'too_late' };

    const changed = order.submitted_code !== code ||
      (order.submitted_amount_cents || null) !== (declaredAmountCents || null);
    if (changed) {
      if (order.code_attempts >= config.maxCodeAttempts) return { result: 'locked' };
      await c.query(
        `UPDATE orders SET submitted_code = $1, submitted_amount_cents = $2,
                code_attempts = code_attempts + 1 WHERE id = $3`,
        [code, declaredAmountCents, order.id]);
      order.submitted_code = code;
      order.submitted_amount_cents = declaredAmountCents;
      order.code_attempts += 1;
    }
    const result = await tryMatch(c, order);
    if (result === 'ambiguous') {
      await audit(c, 'sistema', 'ambiguous_match', { order_id: order.id });
    }
    return { result, attemptsLeft: Math.max(0, config.maxCodeAttempts - order.code_attempts) };
  });
}

/** Al llegar un pago nuevo, intenta casarlo con pedidos que ya ingresaron su código. */
async function matchIncomingPayment(payment) {
  if (!payment.security_code) return null; // sin código: nunca automático
  const cands = await pool.query(
    `SELECT id FROM orders
      WHERE status = ANY($1) AND submitted_code = $2 AND grace_until >= now()
        AND (amount_cents = $3 OR submitted_amount_cents = $3)
      ORDER BY id`,
    [OPEN_STATUSES, payment.security_code, payment.amount_cents]);
  for (const { id } of cands.rows) {
    const res = await tx(async (c) => {
      const r = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
      const order = r.rows[0];
      if (!order || !OPEN_STATUSES.includes(order.status)) return null;
      return tryMatch(c, order);
    });
    if (res === 'paid') return id;
  }
  return null;
}

/** Guarda una notificación cruda y, si es un pago de Yape, crea el registro de pago. */
async function ingestNotification(deviceId, n) {
  const postedAt = new Date(Number(n.postedAt) || Date.now());
  const skew = Math.abs(Date.now() - postedAt.getTime()) / 1000;
  // Si el reloj del celular está muy desfasado (y no es un reenvío de la cola offline), usamos la hora del servidor
  const effectivePosted = postedAt.getTime() > Date.now() + config.maxClockSkewSec * 1000 ? new Date() : postedAt;
  const pkg = String(n.package || '').slice(0, 200);
  const raw = {
    key: String(n.key || '').slice(0, 300),
    title: String(n.title || '').slice(0, 500),
    text: String(n.text || '').slice(0, 2000),
    bigText: String(n.bigText || '').slice(0, 4000),
  };

  const out = await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(777001)'); // serializa la ingesta (volumen bajo)
    const ins = await c.query(
      `INSERT INTO raw_notifications (device_id, package, notif_key, title, text, big_text, posted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (device_id, notif_key, posted_at) DO NOTHING RETURNING id`,
      [deviceId, pkg, raw.key, raw.title, raw.text, raw.bigText, effectivePosted]);
    if (!ins.rows.length) return { result: 'duplicate' };
    const rawId = ins.rows[0].id;

    if (!config.allowedPackages.includes(pkg)) {
      await c.query(`UPDATE raw_notifications SET parse_result = 'ignored' WHERE id = $1`, [rawId]);
      return { result: 'ignored' };
    }
    const parsed = parseYapeNotification(raw);
    if (!parsed) {
      await c.query(`UPDATE raw_notifications SET parse_result = 'unparsed' WHERE id = $1`, [rawId]);
      return { result: 'unparsed' };
    }

    // Duplicado lógico: misma notificación reenviada con otra clave
    const dupSql = parsed.securityCode
      ? `SELECT id FROM payments WHERE amount_cents = $1 AND sender_name = $2 AND security_code = $3
           AND posted_at BETWEEN $4::timestamptz - interval '10 minutes' AND $4::timestamptz + interval '10 minutes'`
      : null;
    if (dupSql) {
      const d = await c.query(dupSql, [parsed.amountCents, parsed.senderName, parsed.securityCode, effectivePosted]);
      if (d.rows.length) {
        await c.query(`UPDATE raw_notifications SET parse_result = 'duplicate', payment_id = $2 WHERE id = $1`,
          [rawId, d.rows[0].id]);
        return { result: 'duplicate', paymentId: d.rows[0].id };
      }
    }

    const p = await c.query(
      `INSERT INTO payments (raw_id, device_id, source_package, amount_cents, sender_name, security_code, posted_at, is_test)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [rawId, deviceId, pkg, parsed.amountCents, parsed.senderName, parsed.securityCode, effectivePosted, isTestDevice(deviceId)]);
    await c.query(`UPDATE raw_notifications SET parse_result = 'payment', payment_id = $2 WHERE id = $1`,
      [rawId, p.rows[0].id]);
    await audit(c, `device:${deviceId}`, 'payment_received', {
      payment_id: p.rows[0].id, amount_cents: parsed.amountCents, has_code: !!parsed.securityCode, skew_sec: Math.round(skew),
    });
    return { result: 'payment', payment: p.rows[0] };
  });

  if (out.result === 'payment') {
    const orderId = await matchIncomingPayment(out.payment);
    return { result: 'payment', paymentId: out.payment.id, matchedOrderId: orderId };
  }
  return out;
}

/** Soporte asigna manualmente un pago a un pedido (decisión humana). */
async function manualAssign(orderId, paymentId, adminUser, ticketId = null) {
  return tx(async (c) => {
    // Orden de bloqueo consistente: pedido -> pago
    const o = await c.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
    if (!o.rows.length) throw new AppError(404, 'order_not_found', 'Pedido no encontrado');
    const order = o.rows[0];
    if (!OPEN_STATUSES.includes(order.status)) throw new AppError(409, 'order_not_open', 'El pedido no está pendiente');
    const p = await c.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]);
    if (!p.rows.length) throw new AppError(404, 'payment_not_found', 'Pago no encontrado');
    if (p.rows[0].status !== 'unassigned') throw new AppError(409, 'payment_taken', 'El pago ya fue asignado o devuelto');
    await assignPayment(c, order, p.rows[0], `support:${adminUser}`, `admin:${adminUser}`);
    if (ticketId) {
      await c.query(
        `UPDATE support_tickets SET status = 'resolved', resolved_at = now(),
                resolution = $2 WHERE id = $1`,
        [ticketId, `Pago #${paymentId} asignado por ${adminUser}`]);
    }
    // cierra otros tickets abiertos del mismo pedido
    await c.query(
      `UPDATE support_tickets SET status = 'resolved', resolved_at = now(),
              resolution = 'Pedido confirmado' WHERE order_id = $1 AND status = 'open'`, [orderId]);
    return { ok: true };
  });
}

function hmacHex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

module.exports = { submitCode, ingestNotification, manualAssign, tryMatch, hmacHex, OPEN_STATUSES };
