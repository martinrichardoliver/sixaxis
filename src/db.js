// SQLite storage (Node's built-in node:sqlite; no external dependencies).
// PostGIS/PostgreSQL is the production target in the plan; the schema is kept
// portable (plain lat/lng columns, ISO date strings).

import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('supplier','buyer','driver','admin')),
  name TEXT NOT NULL,
  business_type TEXT,
  area TEXT, lat REAL, lng REAL,
  phone TEXT UNIQUE,
  coop TEXT,
  referred_by INTEGER REFERENCES users(id),
  referral_paid INTEGER NOT NULL DEFAULT 0,
  created_on TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS crops (
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  local_name TEXT
);

CREATE TABLE IF NOT EXISTS market_prices (
  crop_id INTEGER NOT NULL REFERENCES crops(id),
  grade TEXT NOT NULL,
  date TEXT NOT NULL,
  price REAL NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (crop_id, grade, date)
);

CREATE TABLE IF NOT EXISTS reference_prices (
  crop_id INTEGER NOT NULL REFERENCES crops(id),
  grade TEXT NOT NULL,
  date TEXT NOT NULL,
  p_market REAL, p_platform REAL, p_ask REAL,
  supply_kg REAL NOT NULL, demand_kg REAL NOT NULL,
  adjustment REAL NOT NULL,
  p_ref REAL NOT NULL,
  PRIMARY KEY (crop_id, grade, date)
);

CREATE TABLE IF NOT EXISTS listings (
  id INTEGER PRIMARY KEY,
  supplier_id INTEGER NOT NULL REFERENCES users(id),
  crop_id INTEGER NOT NULL REFERENCES crops(id),
  grade TEXT NOT NULL CHECK (grade IN ('A','B')),
  qty_kg REAL NOT NULL,
  qty_left REAL NOT NULL,
  ask_price REAL NOT NULL,
  haggle_floor REAL,
  harvest_date TEXT NOT NULL,
  listed_on TEXT NOT NULL,
  expires_on TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  buyer_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('preorder','ondemand','haggle')),
  need_date TEXT NOT NULL,
  created_on TEXT NOT NULL,
  paid_total REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open'
);

CREATE TABLE IF NOT EXISTS order_lines (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  crop_id INTEGER NOT NULL REFERENCES crops(id),
  grade TEXT NOT NULL,
  qty_requested REAL NOT NULL,
  qty_assigned REAL NOT NULL,
  p_ref REAL NOT NULL,
  farmer_price REAL NOT NULL,
  transport_price REAL NOT NULL,
  commission_price REAL NOT NULL,
  buyer_unit_price REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS assignments (
  id INTEGER PRIMARY KEY,
  line_id INTEGER NOT NULL REFERENCES order_lines(id),
  supplier_id INTEGER NOT NULL REFERENCES users(id),
  listing_id INTEGER REFERENCES listings(id),
  qty_kg REAL NOT NULL,
  farmer_price REAL NOT NULL,
  due_date TEXT NOT NULL,
  expected_date TEXT,
  status TEXT NOT NULL DEFAULT 'assigned',
    -- assigned | picked_up | delivered | confirmed | replaced | failed
  days_late INTEGER NOT NULL DEFAULT 0,
  price_cut REAL NOT NULL DEFAULT 0,
  late_decision TEXT, -- null | wait | resource
  trip_id INTEGER REFERENCES trips(id),
  picked_kg REAL, picked_on TEXT, pickup_photo TEXT,
  delivered_kg REAL, delivered_on TEXT, delivery_photo TEXT,
  accepted_kg REAL, confirmed_on TEXT,
  closed_on TEXT,
  replaces_id INTEGER REFERENCES assignments(id),
  match_score REAL,
  created_on TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('contracted','pasabuy')),
  from_area TEXT NOT NULL,
  to_area TEXT NOT NULL,
  date TEXT NOT NULL,
  capacity_kg REAL NOT NULL,
  rate_per_kg REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
);

-- Double-entry style money movements: every row moves money between two accounts.
-- Accounts: ext:gcash, escrow, revenue, reserve, fees, marketing,
--           buyer:<id> (wallet credit), farmer:<id> (pending payout), driver:<id>, transport:pool
CREATE TABLE IF NOT EXISTS transfers (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,
  from_acct TEXT NOT NULL,
  to_acct TEXT NOT NULL,
  amount REAL NOT NULL CHECK (amount >= 0),
  kind TEXT NOT NULL,
  order_id INTEGER, assignment_id INTEGER,
  memo TEXT
);

CREATE TABLE IF NOT EXISTS haggles (
  id INTEGER PRIMARY KEY,
  listing_id INTEGER NOT NULL REFERENCES listings(id),
  buyer_id INTEGER NOT NULL REFERENCES users(id),
  qty_kg REAL NOT NULL,
  need_date TEXT NOT NULL,
  buyer_ceiling REAL,
  p_ref REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open | agreed | cancelled
  agreed_price REAL,
  order_id INTEGER REFERENCES orders(id),
  created_on TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS haggle_offers (
  id INTEGER PRIMARY KEY,
  haggle_id INTEGER NOT NULL REFERENCES haggles(id),
  side TEXT NOT NULL CHECK (side IN ('buyer','supplier')),
  price REAL NOT NULL,
  note TEXT
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  text TEXT NOT NULL
);

-- A buyer checkout waiting for an external payment (PayPal). The order is only
-- created after the payment is captured.
CREATE TABLE IF NOT EXISTS payment_intents (
  id INTEGER PRIMARY KEY,
  buyer_id INTEGER NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL,
  request_json TEXT NOT NULL,
  amount REAL NOT NULL,
  provider_order_id TEXT UNIQUE,
  capture_id TEXT,
  status TEXT NOT NULL DEFAULT 'created', -- created | capturing | paid | failed | refunded
  order_id INTEGER REFERENCES orders(id),
  error TEXT,
  created_on TEXT NOT NULL
);

-- Sales feed: every payment event, from our own checkout, PayPal webhooks or a manual fetch.
-- id is the PayPal event id (or "checkout:<capture id>"), so each event is stored once.
CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('checkout','webhook','fetch')),
  event_type TEXT NOT NULL,
  resource_id TEXT,
  provider_order_id TEXT,
  amount REAL, currency TEXT,
  order_id INTEGER REFERENCES orders(id),
  summary TEXT,
  received_at TEXT NOT NULL,
  payload_json TEXT
);

-- Signed-in browser sessions. Only a hash of the cookie token is stored.
-- user_id is empty until a new Google user finishes onboarding (picks a role).
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  google_sub TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT,
  picture TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_listings_match ON listings(crop_id, grade, status);
CREATE INDEX IF NOT EXISTS ix_assign_line ON assignments(line_id);
CREATE INDEX IF NOT EXISTS ix_assign_supplier ON assignments(supplier_id);
CREATE INDEX IF NOT EXISTS ix_transfers_from ON transfers(from_acct);
CREATE INDEX IF NOT EXISTS ix_transfers_to ON transfers(to_acct);
`;

export function openDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/** Adds columns introduced after the first release to existing databases. */
function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(orders)').all().map((c) => c.name));
  if (!cols.has('payment_method')) db.exec("ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'simulated'");
  if (!cols.has('payment_ref')) db.exec('ALTER TABLE orders ADD COLUMN payment_ref TEXT');
  const ucols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  if (!ucols.has('email')) db.exec('ALTER TABLE users ADD COLUMN email TEXT');
  if (!ucols.has('google_sub')) db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_users_google ON users(google_sub) WHERE google_sub IS NOT NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ux_users_email ON users(lower(email)) WHERE email IS NOT NULL');
}

/** Runs fn inside a transaction; nested calls join the outer transaction. */
export function makeTx(db) {
  let depth = 0;
  return (fn) => {
    if (depth > 0) return fn();
    depth++;
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      depth--;
    }
  };
}

/** Converts null-prototype rows into plain objects (JSON-friendly). */
export const plain = (row) => (row ? { ...row } : row);
export const plainAll = (rows) => rows.map((r) => ({ ...r }));
