'use strict';

function int(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) throw new Error(`Variable ${name} debe ser un número`);
  return n;
}
function bool(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'si', 'sí'].includes(v.toLowerCase());
}
function str(name, def) {
  const v = process.env[name];
  return v === undefined || v === '' ? def : v;
}

const config = {
  port: int('PORT', 3000),
  databaseUrl: str('DATABASE_URL', 'postgres://tienda:tienda@localhost:5432/tienda'),
  storeName: str('STORE_NAME', 'Mi Tiendita'),
  yapePhone: str('YAPE_PHONE', ''),
  yapeHolder: str('YAPE_HOLDER', ''),
  supportWhatsapp: str('SUPPORT_WHATSAPP', ''), // ej. 51987654321
  qrImageUrl: str('QR_IMAGE_URL', ''),           // URL de la imagen del QR (alternativa a config/qr-yape.png)

  // Ventanas de tiempo (minutos)
  orderTtlMin: int('ORDER_TTL_MIN', 10),        // plazo para pagar
  graceMin: int('GRACE_MIN', 30),               // pagos tardíos aceptados tras vencer
  cooldownMin: int('AMOUNT_COOLDOWN_MIN', 60),  // el monto no se reutiliza hasta pasado esto

  // Rango de céntimos que se restan al precio de lista (nunca 0)
  minOffset: int('MIN_OFFSET_CENTS', 1),
  maxOffset: int('MAX_OFFSET_CENTS', 99),
  pickAmong: int('PICK_AMONG', 5),              // se elige al azar entre los N montos libres más cercanos

  maxCodeAttempts: int('MAX_CODE_ATTEMPTS', 5),

  // Dispositivo
  deviceSecret: str('DEVICE_SECRET', ''),
  allowedPackages: str('ALLOWED_PACKAGES', 'com.bcp.innovacxion.yapeapp')
    .split(',').map((s) => s.trim()).filter(Boolean),
  deviceStaleSec: int('DEVICE_STALE_SEC', 180),
  requireDeviceOnline: bool('REQUIRE_DEVICE_ONLINE', true),
  maxClockSkewSec: int('MAX_CLOCK_SKEW_SEC', 300),

  // Admin
  adminUser: str('ADMIN_USER', 'admin'),
  adminPassword: str('ADMIN_PASSWORD', ''),

  // Límites por IP (anti-abuso). Pedidos por 10 min, intentos de código por 10 min.
  rateOrders: int('RATE_LIMIT_ORDERS', 10),
  rateCodes: int('RATE_LIMIT_CODES', 20),

  simulatorEnabled: bool('SIMULATOR_ENABLED', true),
  seedDemo: bool('SEED_DEMO', true),
  trustProxy: bool('TRUST_PROXY', true),
};

if (config.minOffset < 1) throw new Error('MIN_OFFSET_CENTS debe ser >= 1 (el precio de lista nunca se asigna)');
if (config.maxOffset < config.minOffset) throw new Error('MAX_OFFSET_CENTS debe ser >= MIN_OFFSET_CENTS');

module.exports = config;
