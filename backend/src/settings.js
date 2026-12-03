'use strict';
/**
 * Ajustes de la tienda: se editan en el panel admin (tabla settings) y, si no
 * están definidos ahí, se toman de las variables de entorno.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { pool } = require('./db');

const EDITABLE = {
  storeName: { env: () => config.storeName, max: 60 },
  yapePhone: { env: () => config.yapePhone, max: 20 },
  yapeHolder: { env: () => config.yapeHolder, max: 80 },
  supportWhatsapp: { env: () => config.supportWhatsapp, max: 20 },
};
const QR_FILE = path.join(__dirname, '..', 'config', 'qr-yape.png');

let cache = null;
let cacheAt = 0;

async function getSettings() {
  if (cache && Date.now() - cacheAt < 5000) return cache;
  const { rows } = await pool.query('SELECT key, value FROM settings');
  const db = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const out = {};
  for (const [k, def] of Object.entries(EDITABLE)) out[k] = db[k] !== undefined ? db[k] : def.env();
  const qr = await pool.query(`SELECT extract(epoch FROM updated_at)::bigint AS v FROM store_assets WHERE key = 'qr'`);
  if (qr.rows.length) out.qrUrl = `/qr-yape.png?v=${qr.rows[0].v}`;
  else if (config.qrImageUrl) out.qrUrl = config.qrImageUrl;
  else if (fs.existsSync(QR_FILE)) out.qrUrl = '/qr-yape.png';
  else out.qrUrl = '';
  out.qrSource = qr.rows.length ? 'panel' : config.qrImageUrl ? 'QR_IMAGE_URL' : out.qrUrl ? 'archivo' : '';
  cache = out;
  cacheAt = Date.now();
  return out;
}

async function saveSettings(input) {
  for (const [k, def] of Object.entries(EDITABLE)) {
    if (input[k] === undefined) continue;
    const v = String(input[k]).trim().slice(0, def.max);
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [k, v]);
  }
  cache = null;
}

async function saveQr(mime, data) {
  await pool.query(
    `INSERT INTO store_assets (key, mime, data) VALUES ('qr', $1, $2)
     ON CONFLICT (key) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data, updated_at = now()`, [mime, data]);
  cache = null;
}

async function deleteQr() {
  await pool.query(`DELETE FROM store_assets WHERE key = 'qr'`);
  cache = null;
}

async function getQrImage() {
  const { rows } = await pool.query(`SELECT mime, data FROM store_assets WHERE key = 'qr'`);
  if (rows.length) return rows[0];
  if (fs.existsSync(QR_FILE)) return { mime: 'image/png', data: fs.readFileSync(QR_FILE) };
  return null;
}

module.exports = { getSettings, saveSettings, saveQr, deleteQr, getQrImage };
