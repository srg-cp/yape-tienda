'use strict';
/**
 * Pruebas de extremo a extremo contra un PostgreSQL real.
 *   TEST_DATABASE_URL=postgres://... npm test
 * ¡Borra todos los datos de esa base! No usar con la base de producción.
 */
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const DB = process.env.TEST_DATABASE_URL;
if (!DB) {
  test('flow (omitido: define TEST_DATABASE_URL)', { skip: true }, () => {});
  return;
}
Object.assign(process.env, {
  DATABASE_URL: DB, PORT: '0', DEVICE_SECRET: 'secreto-de-prueba-1234567890', ADMIN_PASSWORD: 'admin123',
  REQUIRE_DEVICE_ONLINE: 'true', SEED_DEMO: 'false', SIMULATOR_ENABLED: 'true', RATE_LIMIT_ORDERS: '10000', RATE_LIMIT_CODES: '10000',
});
const { start } = require('../src/server');
const { pool } = require('../src/db');

let base, server;
const SECRET = process.env.DEVICE_SECRET;
const ADMIN = 'Basic ' + Buffer.from('admin:admin123').toString('base64');

async function api(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
function signed(path, bodyObj, { secret = SECRET, ts = Date.now() } = {}) {
  const body = JSON.stringify(bodyObj);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  return fetch(base + path, {
    method: 'POST', body,
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'cel-1', 'X-Timestamp': String(ts), 'X-Signature': sig },
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
}
let seq = 0;
function yape(amountCents, name, code, extra = {}) {
  const s = (amountCents / 100).toFixed(2);
  const text = `Yape! ${name} te envió un pago por S/ ${s}.${code ? ` El cód. de seguridad es: ${code}` : ''}`;
  return signed('/api/device/notifications', {
    package: 'com.bcp.innovacxion.yapeapp', key: `k-${++seq}`, title: 'Confirmación de Pago',
    text, bigText: text, postedAt: Date.now(), ...extra,
  });
}
const order = (productId, name = 'Cliente') => api('POST', '/api/orders', { productId, customerName: name });
const status = async (token) => (await api('GET', `/api/orders/${token}`)).body.status;

let P1, P2; // productos de 29.90

test.before(async () => {
  await pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
  server = await start();
  base = `http://127.0.0.1:${server.address().port}`;
  const a = await pool.query(`INSERT INTO products (name, price_cents) VALUES ('Polo', 2990), ('Taza', 2990), ('Gorra', 3500) RETURNING id`);
  P1 = a.rows[0].id; P2 = a.rows[1].id;
});
test.after(async () => { server.close(); await pool.end(); });

test('sin celular conectado no se aceptan pedidos', async () => {
  const r = await order(P1);
  assert.equal(r.status, 503);
});

test('simulador: abre la tienda solo si nunca se conectó un celular real; sus pagos son PRUEBA', async () => {
  const hb = await api('POST', '/admin/api/simulate/heartbeat', {}, { Authorization: ADMIN });
  assert.equal(hb.status, 200);
  const o = await order(P1, 'Tester');
  assert.equal(o.status, 201);
  const sim = await api('POST', '/admin/api/simulate', { amount: (o.body.amountCents / 100).toFixed(2), code: '808' }, { Authorization: ADMIN });
  assert.equal(sim.body.result, 'payment');
  assert.equal((await api('POST', `/api/orders/${o.body.token}/code`, { code: '808' })).body.result, 'paid');
  const r = await pool.query('SELECT o.is_test, p.is_test AS p_test FROM orders o JOIN payments p ON p.id = o.payment_id WHERE o.public_token = $1', [o.body.token]);
  assert.equal(r.rows[0].is_test, true);
  assert.equal(r.rows[0].p_test, true);
});

test('firma inválida y hora desfasada se rechazan', async () => {
  assert.equal((await signed('/api/device/heartbeat', {}, { secret: 'otro-secreto-xxxxxxxxxxxx' })).status, 401);
  assert.equal((await signed('/api/device/heartbeat', {}, { ts: Date.now() - 3600_000 })).status, 401);
  assert.equal((await signed('/api/device/heartbeat', {})).status, 200);
});

test('60 pedidos simultáneos: todos con monto único, nunca el precio de lista', async () => {
  const rs = await Promise.all(Array.from({ length: 60 }, (_, i) => order(i % 2 ? P1 : P2, `C${i}`)));
  for (const r of rs) assert.equal(r.status, 201, JSON.stringify(r.body));
  const amounts = rs.map((r) => r.body.amountCents);
  assert.equal(new Set(amounts).size, 60, 'montos repetidos');
  for (const a of amounts) { assert.ok(a < 2990 && a >= 2891); assert.notEqual(a, 2990); }
  const db = await pool.query('SELECT count(*)::int n, count(DISTINCT amount_cents)::int d FROM amount_locks');
  assert.equal(db.rows[0].n, db.rows[0].d);
});

test('pago exacto + código: se confirma (código antes o después del pago)', async () => {
  const a = (await order(P1, 'Ana')).body;
  await yape(a.amountCents, 'ANA TORRES', '427');
  const r = await api('POST', `/api/orders/${a.token}/code`, { code: '427' });
  assert.equal(r.body.result, 'paid');

  // código primero, la notificación llega después
  const b = (await order(P1, 'Beto')).body;
  const r2 = await api('POST', `/api/orders/${b.token}/code`, { code: '318' });
  assert.equal(r2.body.result, 'waiting');
  const n = await yape(b.amountCents, 'LUIS (amigo de Beto)', '318');
  assert.equal(n.body.results[0].result, 'payment');
  assert.equal(await status(b.token), 'paid');
});

test('código incorrecto no confirma; intentos limitados', async () => {
  const c = (await order(P1, 'Caro')).body;
  await yape(c.amountCents, 'CARO', '111');
  for (let i = 0; i < 5; i++) {
    const r = await api('POST', `/api/orders/${c.token}/code`, { code: String(200 + i) });
    assert.equal(r.body.result, 'waiting');
  }
  const r = await api('POST', `/api/orders/${c.token}/code`, { code: '111' });
  assert.equal(r.body.result, 'locked');
  assert.equal(await status(c.token), 'pending');
});

test('pago "de costumbre" (29.90) nunca se asigna solo; con monto declarado + código sí', async () => {
  const d = (await order(P1, 'Dani')).body;
  const e = (await order(P1, 'Eva')).body;
  await yape(2990, 'DANI', '555');                  // Dani pagó 29.90 por costumbre
  await yape(e.amountCents, 'EVA', '777');          // Eva pagó bien
  // Dani pone su código pero no declara monto: no hay match exacto -> espera
  assert.equal((await api('POST', `/api/orders/${d.token}/code`, { code: '555' })).body.result, 'waiting');
  // Eva confirma normal
  assert.equal((await api('POST', `/api/orders/${e.token}/code`, { code: '777' })).body.result, 'paid');
  // Dani declara que pagó 29.90
  const r = await api('POST', `/api/orders/${d.token}/code`, { code: '555', paidAmount: '29.90' });
  assert.equal(r.body.result, 'paid');
  const o = await pool.query('SELECT confirmed_by, paid_amount_cents FROM orders WHERE public_token = $1', [d.token]);
  assert.equal(o.rows[0].confirmed_by, 'auto_diff');
  assert.equal(o.rows[0].paid_amount_cents, 2990);
});

test('NUNCA cruza: pago con el monto reservado de otro pedido no se puede reclamar declarando ese monto', async () => {
  const x = (await order(P1, 'Xavi')).body;
  const y = (await order(P1, 'Yola')).body;
  const mayor = Math.max(x.amountCents, y.amountCents);
  const [owner, other] = mayor === x.amountCents ? [x, y] : [y, x];
  // Alguien paga EXACTAMENTE el monto de "owner" con código 909 (error o mala fe)
  await yape(owner.amountCents, 'DESCONOCIDO', '909');
  // "other" intenta reclamarlo declarando ese monto + código
  const r = await api('POST', `/api/orders/${other.token}/code`, { code: '909', paidAmount: (owner.amountCents / 100).toFixed(2) });
  assert.equal(r.body.result, 'waiting');
  assert.equal(await status(other.token), 'pending');
});

test('pago sin código de seguridad: nunca automático, solo soporte', async () => {
  const f = (await order(P2, 'Fer')).body;
  await yape(f.amountCents, 'FER (Plin)', null);
  const r = await api('POST', `/api/orders/${f.token}/code`, { code: '123' });
  assert.equal(r.body.result, 'waiting');
  const t = await api('POST', `/api/orders/${f.token}/support`, { payerName: 'Fer', paidAmount: (f.amountCents / 100).toFixed(2), message: 'Pagué desde Plin' });
  assert.equal(t.body.result, 'ticket_created');
  const tickets = (await api('GET', '/admin/api/tickets', undefined, { Authorization: ADMIN })).body;
  const tk = tickets.find((x) => x.order_number === f.number);
  const cands = (await api('GET', `/admin/api/tickets/${tk.id}/candidates`, undefined, { Authorization: ADMIN })).body;
  const pay = cands.find((p) => p.amount_match);
  assert.ok(pay);
  const a = await api('POST', `/admin/api/orders/${f.number}/assign`, { paymentId: pay.id, ticketId: tk.id }, { Authorization: ADMIN });
  assert.equal(a.status, 200);
  assert.equal(await status(f.token), 'paid');
  // y ese pago ya no se puede asignar a otro pedido
  const g = (await order(P2, 'Gabi')).body;
  const a2 = await api('POST', `/admin/api/orders/${g.number}/assign`, { paymentId: pay.id }, { Authorization: ADMIN });
  assert.equal(a2.status, 409);
});

test('notificaciones duplicadas generan un solo pago', async () => {
  const before = (await pool.query('SELECT count(*)::int n FROM payments')).rows[0].n;
  const body = { package: 'com.bcp.innovacxion.yapeapp', key: 'dup-1', title: 'Confirmación de Pago',
    text: 'Yape! DUP te envió un pago por S/ 12.34. El cód. de seguridad es: 999', postedAt: Date.now() };
  await signed('/api/device/notifications', body);
  await signed('/api/device/notifications', body);                     // misma clave
  await signed('/api/device/notifications', { ...body, key: 'dup-2' }); // otra clave, mismo contenido
  const after = (await pool.query('SELECT count(*)::int n FROM payments')).rows[0].n;
  assert.equal(after - before, 1);
});

test('notificaciones de otras apps se ignoran', async () => {
  const r = await signed('/api/device/notifications', { package: 'com.fake.app', key: 'f1',
    text: 'Yape! HACKER te envió un pago por S/ 29.87. El cód. de seguridad es: 123', postedAt: Date.now() });
  assert.equal(r.body.results[0].result, 'ignored');
});

test('dos pagos idénticos (monto+código) => ambiguo, no se asigna', async () => {
  const h = (await order(P1, 'Hugo')).body;
  await yape(2990, 'PEPE', '246');
  await yape(2990, 'LALO', '246');
  const r = await api('POST', `/api/orders/${h.token}/code`, { code: '246', paidAmount: '29.90' });
  assert.equal(r.body.result, 'ambiguous');
  assert.equal(await status(h.token), 'pending');
});

test('carrera: dos pedidos reclaman el mismo pago a la vez -> solo uno lo obtiene', async () => {
  const i = (await order(P1, 'Iris')).body;
  const j = (await order(P1, 'Juan')).body;
  await yape(3490, 'RARO', '135'); // monto no reservado por nadie
  const rs = await Promise.all([
    api('POST', `/api/orders/${i.token}/code`, { code: '135', paidAmount: '34.90' }),
    api('POST', `/api/orders/${j.token}/code`, { code: '135', paidAmount: '34.90' }),
  ]);
  const paid = rs.filter((r) => r.body.result === 'paid').length;
  assert.equal(paid, 1);
  const c = await pool.query(`SELECT count(*)::int n FROM orders WHERE payment_id = (SELECT id FROM payments WHERE security_code='135')`);
  assert.equal(c.rows[0].n, 1);
});

test('reporte CSV del mes', async () => {
  const r = await fetch(base + '/admin/api/report.csv', { headers: { Authorization: ADMIN } });
  assert.equal(r.status, 200);
  const t = await r.text();
  assert.match(t, /precio_lista,descuento,monto_asignado,monto_cobrado/);
});

test('con celular real registrado, el latido del simulador no mantiene la tienda abierta', async () => {
  await pool.query(`UPDATE devices SET last_seen_at = now() - interval '1 hour' WHERE device_id NOT LIKE 'simulador%'`);
  await api('POST', '/admin/api/simulate/heartbeat', {}, { Authorization: ADMIN });
  assert.equal((await order(P1, 'Z')).status, 503);
  await signed('/api/device/heartbeat', {});
  assert.equal((await order(P1, 'Z')).status, 201);
});

test('pagos de prueba no cuentan en ventas del día ni en el reporte', async () => {
  const s = (await api('GET', '/admin/api/summary', undefined, { Authorization: ADMIN })).body;
  const real = await pool.query(`SELECT coalesce(sum(paid_amount_cents),0)::int n FROM orders WHERE NOT is_test AND paid_at IS NOT NULL`);
  assert.equal(s.todayPaidCents, real.rows[0].n);
  const csv = await (await fetch(base + '/admin/api/report.csv', { headers: { Authorization: ADMIN } })).text();
  assert.ok(!csv.includes('Tester'));
});

test('ajustes: número de Yape y QR desde el panel', async () => {
  const bad = await api('PUT', '/admin/api/settings', { yapePhone: 'abc' }, { Authorization: ADMIN });
  assert.equal(bad.status, 400);
  const ok = await api('PUT', '/admin/api/settings', { yapePhone: '987 111 222', yapeHolder: 'Tienda SAC' }, { Authorization: ADMIN });
  assert.equal(ok.status, 200);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(200, 1)]);
  const up = await fetch(base + '/admin/api/settings/qr', { method: 'POST', headers: { Authorization: ADMIN, 'Content-Type': 'image/png' }, body: png });
  assert.equal(up.status, 200);
  const cfg = (await api('GET', '/api/config')).body;
  assert.equal(cfg.yapePhone, '987 111 222');
  assert.match(cfg.qrUrl, /^\/qr-yape\.png\?v=/);
  const img = await fetch(base + cfg.qrUrl);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal((await img.arrayBuffer()).byteLength, png.length);
});
