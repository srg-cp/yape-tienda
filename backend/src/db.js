'use strict';
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('./config');

const pool = new Pool({ connectionString: config.databaseUrl, max: 20 });

async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

async function audit(client, actor, action, details = {}) {
  await (client || pool).query(
    'INSERT INTO audit_log (actor, action, details) VALUES ($1, $2, $3)',
    [actor, action, JSON.stringify(details)]
  );
}

async function waitForDb(retries = 30) {
  for (let i = 0; i < retries; i++) {
    try { await pool.query('SELECT 1'); return; } catch (e) {
      console.log(`Esperando base de datos... (${i + 1}/${retries})`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error('No se pudo conectar a la base de datos');
}

async function migrate() {
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  // Evita que dos instancias migren a la vez
  await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(424242)');
    await c.query(sql);
  });
}

async function seed() {
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM products');
  if (rows[0].n > 0) return;
  const demo = [
    ['Producto S/ 10', 'Producto de ejemplo. Edita nombre y precio en el panel.', 1000, '/img/taza.svg'],
    ['Producto S/ 13', 'Producto de ejemplo. Edita nombre y precio en el panel.', 1300, '/img/polo.svg'],
    ['Producto S/ 15', 'Producto de ejemplo. Edita nombre y precio en el panel.', 1500, '/img/gorra.svg'],
  ];
  for (const [n, d, p, img] of demo) {
    await pool.query('INSERT INTO products (name, description, price_cents, image_url) VALUES ($1,$2,$3,$4)', [n, d, p, img]);
  }
  console.log('Productos de demostración creados');
}

module.exports = { pool, tx, audit, migrate, seed, waitForDb };
