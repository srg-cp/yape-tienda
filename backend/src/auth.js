'use strict';
const crypto = require('crypto');
const config = require('./config');
const { hmacHex } = require('./matching');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * El celular firma cada petición:
 *   X-Device-Id: <id>
 *   X-Timestamp: <epoch ms>
 *   X-Signature: hex(HMAC_SHA256(DEVICE_SECRET, timestamp + "." + body))
 * El secreto nunca viaja por la red y una petición capturada no se puede reutilizar
 * pasado MAX_CLOCK_SKEW_SEC (y los duplicados se descartan en la BD).
 */
function deviceAuth(req, res, next) {
  if (!config.deviceSecret || config.deviceSecret.length < 16) {
    return res.status(503).json({ error: 'DEVICE_SECRET no configurado (mínimo 16 caracteres)' });
  }
  const deviceId = String(req.get('X-Device-Id') || '').trim();
  const ts = String(req.get('X-Timestamp') || '');
  const sig = String(req.get('X-Signature') || '').toLowerCase();
  if (!/^[\w.-]{1,64}$/.test(deviceId) || !/^\d{10,16}$/.test(ts) || !/^[0-9a-f]{64}$/.test(sig)) {
    return res.status(401).json({ error: 'cabeceras inválidas' });
  }
  if (Math.abs(Date.now() - Number(ts)) > config.maxClockSkewSec * 1000) {
    return res.status(401).json({ error: 'hora del dispositivo desfasada; activa la hora automática' });
  }
  const expected = hmacHex(config.deviceSecret, `${ts}.${req.rawBody ? req.rawBody.toString('utf8') : ''}`);
  if (!safeEqual(expected, sig)) return res.status(401).json({ error: 'firma inválida' });
  req.deviceId = deviceId;
  next();
}

function adminAuth(req, res, next) {
  if (!config.adminPassword) return res.status(503).send('ADMIN_PASSWORD no configurado');
  const h = req.get('Authorization') || '';
  if (h.startsWith('Basic ')) {
    const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
    const p = rest.join(':');
    if (safeEqual(u, config.adminUser) && safeEqual(p, config.adminPassword)) {
      req.adminUser = u;
      return next();
    }
  }
  res.set('WWW-Authenticate', 'Basic realm="Panel de la tienda", charset="UTF-8"');
  return res.status(401).send('Autenticación requerida');
}

module.exports = { deviceAuth, adminAuth };
