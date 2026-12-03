#!/usr/bin/env node
'use strict';
/**
 * Simula el celular: envía notificaciones de Yape firmadas igual que la app Android.
 *
 *   node scripts/simulate.js --amount 29.87 --code 427 --name "Juan P."
 *   node scripts/simulate.js --heartbeat            (latido cada 60 s, simula celular conectado)
 *
 * Dentro de Docker:
 *   docker compose exec app node scripts/simulate.js --amount 29.87 --code 427
 *
 * Opciones: --url (def. http://127.0.0.1:3000)  --secret (def. $DEVICE_SECRET)  --device (def. simulador-cli)
 */
const crypto = require('crypto');

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) args[a.slice(2)] = true;
  else { args[a.slice(2)] = next; i++; }
}
const url = String(args.url || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/$/, '');
const secret = String(args.secret || process.env.DEVICE_SECRET || '');
const device = String(args.device || 'simulador-cli');
if (secret.length < 16) { console.error('Falta --secret o DEVICE_SECRET (mín. 16 caracteres)'); process.exit(1); }

async function send(path, obj) {
  const body = JSON.stringify(obj);
  const ts = String(Date.now());
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
  const r = await fetch(url + path, {
    method: 'POST', body,
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': device, 'X-Timestamp': ts, 'X-Signature': sig, 'X-App-Version': 'sim' },
  });
  return { status: r.status, body: await r.text() };
}

(async () => {
  if (args.heartbeat) {
    const beat = async () => console.log(new Date().toLocaleTimeString(), 'latido', (await send('/api/device/heartbeat', { info: 'simulador' })).status);
    await beat();
    setInterval(beat, 60000);
    return;
  }
  if (!args.amount) { console.error('Indica --amount 29.87 (y opcionalmente --code 427 --name "Juan P.")'); process.exit(1); }
  const name = args.name || 'Juan P.';
  const code = /^\d{3}$/.test(String(args.code || '')) ? String(args.code) : null;
  const text = args.text || `Yape! ${name} te envió un pago por S/ ${args.amount}.${code ? ` El cód. de seguridad es: ${code}` : ''}`;
  await send('/api/device/heartbeat', { info: 'simulador' });
  const r = await send('/api/device/notifications', {
    package: args.package || 'com.bcp.innovacxion.yapeapp',
    key: `sim-${Date.now()}`, title: 'Confirmación de Pago', text, bigText: text, postedAt: Date.now(),
  });
  console.log('Enviado:', text);
  console.log('Respuesta:', r.status, r.body);
})().catch((e) => { console.error(e.message); process.exit(1); });
