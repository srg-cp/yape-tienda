-- Esquema idempotente: se ejecuta en cada arranque del backend.
-- Todo monto se guarda en CÉNTIMOS (entero) para evitar errores de redondeo.

CREATE TABLE IF NOT EXISTS products (
  id            SERIAL PRIMARY KEY,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  price_cents   INTEGER NOT NULL CHECK (price_cents >= 200),
  image_url     TEXT NOT NULL DEFAULT '',
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  id                 SERIAL PRIMARY KEY,
  public_token       TEXT NOT NULL UNIQUE,
  product_id         INTEGER NOT NULL REFERENCES products(id),
  product_name       TEXT NOT NULL,
  quantity           INTEGER NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 20),
  customer_name      TEXT NOT NULL,
  customer_phone     TEXT NOT NULL DEFAULT '',
  customer_note      TEXT NOT NULL DEFAULT '',
  list_price_cents   INTEGER NOT NULL,          -- precio de lista (cantidad x precio)
  amount_cents       INTEGER NOT NULL,          -- monto ÚNICO que debe pagar
  discount_cents     INTEGER NOT NULL,          -- list_price - amount
  status             TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','paid','expired','delivered','cancelled')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at         TIMESTAMPTZ NOT NULL,      -- fin del plazo para pagar
  grace_until        TIMESTAMPTZ NOT NULL,      -- hasta cuándo se acepta confirmar un pago tardío
  submitted_code     TEXT,                      -- último código de seguridad ingresado por el cliente
  submitted_amount_cents INTEGER,               -- monto que el cliente declara haber pagado (si fue distinto)
  code_attempts      INTEGER NOT NULL DEFAULT 0,
  paid_at            TIMESTAMPTZ,
  paid_amount_cents  INTEGER,
  payment_id         INTEGER UNIQUE,
  confirmed_by       TEXT,                      -- 'auto' | 'auto_diff' | 'support:<usuario>'
  delivered_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS orders_status_idx ON orders(status);
CREATE INDEX IF NOT EXISTS orders_code_idx ON orders(submitted_code) WHERE status IN ('pending','expired');

-- Reserva de montos. La PRIMARY KEY sobre amount_cents es la garantía de que
-- dos pedidos vigentes NUNCA comparten el mismo monto. La reserva dura el plazo
-- de pago + gracia + enfriamiento, para que un monto no se reutilice pronto.
CREATE TABLE IF NOT EXISTS amount_locks (
  amount_cents  INTEGER PRIMARY KEY,
  order_id      INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  release_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS amount_locks_release_idx ON amount_locks(release_at);

-- Toda notificación recibida del celular se guarda tal cual (auditoría).
CREATE TABLE IF NOT EXISTS raw_notifications (
  id             SERIAL PRIMARY KEY,
  device_id      TEXT NOT NULL,
  package        TEXT NOT NULL,
  notif_key      TEXT NOT NULL DEFAULT '',
  title          TEXT NOT NULL DEFAULT '',
  text           TEXT NOT NULL DEFAULT '',
  big_text       TEXT NOT NULL DEFAULT '',
  posted_at      TIMESTAMPTZ NOT NULL,
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  parse_result   TEXT NOT NULL DEFAULT 'pending',   -- payment | duplicate | ignored | unparsed
  payment_id     INTEGER,
  UNIQUE (device_id, notif_key, posted_at)
);

CREATE TABLE IF NOT EXISTS payments (
  id              SERIAL PRIMARY KEY,
  raw_id          INTEGER REFERENCES raw_notifications(id),
  device_id       TEXT NOT NULL,
  source_package  TEXT NOT NULL,
  amount_cents    INTEGER NOT NULL,
  sender_name     TEXT NOT NULL DEFAULT '',
  security_code   TEXT,                            -- 3 dígitos o NULL si no vino
  posted_at       TIMESTAMPTZ NOT NULL,            -- hora del celular
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  status          TEXT NOT NULL DEFAULT 'unassigned'
                  CHECK (status IN ('unassigned','assigned','refund_pending','refunded')),
  order_id        INTEGER UNIQUE REFERENCES orders(id),
  assigned_at     TIMESTAMPTZ,
  note            TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS payments_lookup_idx ON payments(security_code, amount_cents) WHERE status = 'unassigned';

DO $$ BEGIN
  ALTER TABLE orders ADD CONSTRAINT orders_payment_fk FOREIGN KEY (payment_id) REFERENCES payments(id);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS devices (
  device_id     TEXT PRIMARY KEY,
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  app_version   TEXT NOT NULL DEFAULT '',
  info          TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS support_tickets (
  id                SERIAL PRIMARY KEY,
  order_id          INTEGER NOT NULL REFERENCES orders(id),
  payer_name        TEXT NOT NULL DEFAULT '',
  paid_amount_cents INTEGER,
  security_code     TEXT,
  approx_time       TEXT NOT NULL DEFAULT '',
  contact           TEXT NOT NULL DEFAULT '',
  message           TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','rejected')),
  resolution        TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at       TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_log (
  id       BIGSERIAL PRIMARY KEY,
  at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor    TEXT NOT NULL,
  action   TEXT NOT NULL,
  details  JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- Pagos/pedidos de prueba (enviados por el simulador). No cuentan en ventas ni reportes.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders   ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE;

-- Ajustes editables desde el panel (tienen prioridad sobre las variables de entorno)
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Archivos subidos desde el panel (p. ej. la imagen del QR de Yape)
CREATE TABLE IF NOT EXISTS store_assets (
  key         TEXT PRIMARY KEY,
  mime        TEXT NOT NULL,
  data        BYTEA NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
