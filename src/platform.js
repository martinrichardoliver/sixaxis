// Platform services: the backend shared by the Supplier, Buyer, Driver and Admin apps.
// Pure algorithms live in ./domain; this file handles state, money and workflow.

import { DEFAULTS } from './config.js';
import { makeTx, plain, plainAll } from './db.js';
import { addDays, diffDays, nextTripDay, haversineKm, round2 } from './domain/util.js';
import { referencePrice, platformPrice, askPrice, buyerUnitPrice } from './domain/pricing.js';
import { allocate } from './domain/matching.js';
import { supplierRating, reliabilityFor } from './domain/rating.js';
import { lateCut, noReplacementCredit, settle } from './domain/lateness.js';
import { evaluateOffer, canMeetHalfway, meetHalfwayPrice, minOffer } from './domain/haggle.js';

export class AppError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const GRADES = ['A', 'B'];
const OPEN_STATUSES = ['assigned', 'picked_up'];
const FINAL_STATUSES = ['confirmed', 'failed', 'replaced'];
const inList = (arr) => arr.map((s) => `'${s}'`).join(',');

export class Platform {
  constructor(db, { startDate = '2026-12-18', random = Math.random } = {}) {
    this.db = db;
    this.tx = makeTx(db);
    this.random = random;
    if (!this.getSetting('today')) this.setSetting('today', startDate);
  }

  // ---------------------------------------------------------------- basics
  all(sql, ...p) { return plainAll(this.db.prepare(sql).all(...p)); }
  one(sql, ...p) { return plain(this.db.prepare(sql).get(...p)); }
  run(sql, ...p) { return this.db.prepare(sql).run(...p); }
  insert(sql, ...p) { return Number(this.run(sql, ...p).lastInsertRowid); }

  getSetting(key) {
    const r = this.one('SELECT value FROM settings WHERE key = ?', key);
    return r ? JSON.parse(r.value) : undefined;
  }
  setSetting(key, value) {
    this.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }
  config() { return { ...DEFAULTS, ...(this.getSetting('overrides') || {}) }; }
  updateConfig(patch) {
    const allowed = Object.keys(DEFAULTS);
    const clean = Object.fromEntries(Object.entries(patch).filter(([k]) => allowed.includes(k)));
    this.setSetting('overrides', { ...(this.getSetting('overrides') || {}), ...clean });
    return this.config();
  }
  today() { return this.getSetting('today'); }

  notify(userId, text) {
    if (userId == null) return;
    this.run('INSERT INTO notifications(user_id, date, text) VALUES (?, ?, ?)', userId, this.today(), text);
  }
  notifications(userId, limit = 30) {
    return this.all('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?', userId, limit);
  }

  // ---------------------------------------------------------------- Google accounts & sessions
  static SESSION_DAYS = 7;

  /** The platform user linked to a Google account: by Google id, else by email (then linked). */
  userForGoogle({ sub, email }) {
    let u = this.one('SELECT * FROM users WHERE google_sub = ?', sub);
    if (!u && email) {
      u = this.one('SELECT * FROM users WHERE lower(email) = lower(?) AND google_sub IS NULL', email);
      if (u) this.run('UPDATE users SET google_sub = ? WHERE id = ?', sub, u.id);
    }
    return u ? this.user(u.id) : null;
  }

  createSession(tokenHash, profile, userId = null) {
    const now = new Date();
    const expires = new Date(now.getTime() + Platform.SESSION_DAYS * 86400000);
    this.run(`INSERT INTO auth_sessions(token_hash, user_id, google_sub, email, name, picture, created_at, expires_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, tokenHash, userId, profile.sub, profile.email, profile.name, profile.picture,
    now.toISOString(), expires.toISOString());
  }
  session(tokenHash) {
    const s = this.one('SELECT * FROM auth_sessions WHERE token_hash = ? AND expires_at > ?', tokenHash, new Date().toISOString());
    if (!s) return null;
    return { ...s, user: s.user_id ? this.one('SELECT * FROM users WHERE id = ?', s.user_id) : null };
  }
  endSession(tokenHash) { this.run('DELETE FROM auth_sessions WHERE token_hash = ?', tokenHash); }

  /** New Google user picks a role; the account is created and linked to the session. */
  onboard(tokenHash, { role, name, businessType = null, area, lat, lng, phone = null }, { allowAdmin = false } = {}) {
    return this.tx(() => {
      const s = this.session(tokenHash);
      if (!s) throw new AppError('Sign in first', 401);
      if (s.user) throw new AppError('Account already set up');
      const roles = ['buyer', 'supplier', 'driver', ...(allowAdmin ? ['admin'] : [])];
      if (!roles.includes(role)) throw new AppError(`Role must be one of: ${roles.join(', ')}`, 403);
      if (phone && this.userByPhone(phone)) throw new AppError('That mobile number is already registered');
      const u = this.createUser({ role, name: name || s.name, businessType, area, lat, lng, phone: phone || null });
      this.run('UPDATE users SET email = ?, google_sub = ? WHERE id = ?', s.email, s.google_sub, u.id);
      this.run('UPDATE auth_sessions SET user_id = ? WHERE google_sub = ?', u.id, s.google_sub);
      if (role === 'admin') this.notify(u.id, 'Admin account created with Google sign-in.');
      return this.user(u.id);
    });
  }

  /** Admins linked to a Google account (used to decide whether the first sign-in may become admin). */
  googleAdminCount() {
    return this.one("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND google_sub IS NOT NULL").n;
  }

  // ---------------------------------------------------------------- users & crops
  createUser({ role, name, businessType = null, area, lat, lng, phone = null, coop = null, referredBy = null }) {
    if (!role || !name) throw new AppError('role and name are required');
    const id = this.insert(
      `INSERT INTO users(role, name, business_type, area, lat, lng, phone, coop, referred_by, created_on)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      role, name, businessType, area ?? null, lat ?? null, lng ?? null, phone, coop, referredBy, this.today());
    return this.user(id);
  }
  user(id) {
    const u = this.one('SELECT * FROM users WHERE id = ?', id);
    if (!u) throw new AppError(`User ${id} not found`, 404);
    return u;
  }
  users(role) {
    return role ? this.all('SELECT * FROM users WHERE role = ? ORDER BY id', role) : this.all('SELECT * FROM users ORDER BY id');
  }
  userByPhone(phone) { return this.one('SELECT * FROM users WHERE phone = ?', phone); }

  createCrop(name, localName = null) {
    return this.insert('INSERT INTO crops(name, local_name) VALUES (?, ?)', name, localName);
  }
  crops() { return this.all('SELECT * FROM crops ORDER BY name'); }
  cropByName(name) { return this.one('SELECT * FROM crops WHERE lower(name) = lower(?) OR lower(local_name) = lower(?)', name, name); }

  // ---------------------------------------------------------------- money
  transfer(from, to, amount, kind, { orderId = null, assignmentId = null, memo = null } = {}) {
    const amt = round2(amount);
    if (amt <= 0) return;
    this.run(`INSERT INTO transfers(date, from_acct, to_acct, amount, kind, order_id, assignment_id, memo)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, this.today(), from, to, amt, kind, orderId, assignmentId, memo);
  }
  balance(acct) {
    const r = this.one(`SELECT COALESCE(SUM(CASE WHEN to_acct = :a THEN amount ELSE 0 END), 0)
                             - COALESCE(SUM(CASE WHEN from_acct = :a THEN amount ELSE 0 END), 0) AS bal
                        FROM transfers WHERE to_acct = :a OR from_acct = :a`, { a: acct });
    return round2(r.bal);
  }
  ledger({ account = null, limit = 200 } = {}) {
    return account
      ? this.all('SELECT * FROM transfers WHERE from_acct = ? OR to_acct = ? ORDER BY id DESC LIMIT ?', account, account, limit)
      : this.all('SELECT * FROM transfers ORDER BY id DESC LIMIT ?', limit);
  }

  // ---------------------------------------------------------------- pricing
  setMarketPrice(cropId, grade, date, price, source = 'manual') {
    this.run(`INSERT INTO market_prices(crop_id, grade, date, price, source) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(crop_id, grade, date) DO UPDATE SET price = excluded.price, source = excluded.source`,
    cropId, grade, date, round2(price), source);
  }
  marketPrice(cropId, grade, date) {
    const r = this.one('SELECT price FROM market_prices WHERE crop_id = ? AND grade = ? AND date <= ? ORDER BY date DESC LIMIT 1', cropId, grade, date);
    return r ? r.price : null;
  }

  /** Daily pricing run: writes a reference price for every crop and grade. */
  computeReferencePrices(date = this.today()) {
    const cfg = this.config();
    const from = addDays(date, -cfg.platformWindowDays);
    const out = [];
    for (const crop of this.crops()) {
      for (const grade of GRADES) {
        const pMarket = this.marketPrice(crop.id, grade, date);
        const done = this.all(
          `SELECT a.farmer_price * (1 - a.price_cut) AS price, a.accepted_kg AS qtyKg
             FROM assignments a JOIN order_lines l ON l.id = a.line_id
            WHERE l.crop_id = ? AND l.grade = ? AND a.status = 'confirmed'
              AND a.confirmed_on >= ? AND a.confirmed_on < ? AND a.accepted_kg > 0`,
          crop.id, grade, from, date);
        const pPlatform = platformPrice(done);
        const active = this.activeListings(crop.id, grade, date);
        const pAsk = askPrice(active.map((l) => l.ask_price));
        const supplyKg = active.reduce((s, l) => s + l.qty_left, 0);
        const demandKg = this.one(
          `SELECT COALESCE(SUM(a.qty_kg), 0) AS kg FROM assignments a JOIN order_lines l ON l.id = a.line_id
            WHERE l.crop_id = ? AND l.grade = ? AND a.status IN (${inList(OPEN_STATUSES)})`, crop.id, grade).kg;
        const ref = referencePrice({ pMarket, pPlatform, pAsk, supplyKg, demandKg }, cfg);
        if (!ref) continue;
        this.run(`INSERT INTO reference_prices(crop_id, grade, date, p_market, p_platform, p_ask, supply_kg, demand_kg, adjustment, p_ref)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(crop_id, grade, date) DO UPDATE SET p_market = excluded.p_market, p_platform = excluded.p_platform,
                    p_ask = excluded.p_ask, supply_kg = excluded.supply_kg, demand_kg = excluded.demand_kg,
                    adjustment = excluded.adjustment, p_ref = excluded.p_ref`,
        crop.id, grade, date, pMarket, pPlatform, pAsk, round2(supplyKg), round2(demandKg), ref.adjustment, ref.pRef);
        out.push({ cropId: crop.id, grade, ...ref });
      }
    }
    return out;
  }

  refPrice(cropId, grade, date = this.today()) {
    let r = this.one('SELECT p_ref FROM reference_prices WHERE crop_id = ? AND grade = ? AND date = ?', cropId, grade, date);
    if (!r) {
      this.computeReferencePrices(date);
      r = this.one('SELECT p_ref FROM reference_prices WHERE crop_id = ? AND grade = ? AND date = ?', cropId, grade, date);
    }
    if (!r) throw new AppError('No reference price for this crop and grade yet (no market price or listings)');
    return r.p_ref;
  }

  /** Price board: reference price, buyer price and farmer net per kg. */
  priceBoard(date = this.today()) {
    const cfg = this.config();
    if (!this.one('SELECT 1 FROM reference_prices WHERE date = ? LIMIT 1', date)) this.computeReferencePrices(date);
    return this.all(
      `SELECT r.*, c.name AS crop, c.local_name FROM reference_prices r JOIN crops c ON c.id = r.crop_id
        WHERE r.date = ? ORDER BY c.name, r.grade`, date)
      .map((r) => ({ ...r, ...buyerUnitPrice(r.p_ref, cfg) }));
  }
  priceHistory(cropId, grade, days = 30) {
    return this.all(`SELECT date, p_ref, p_market, p_platform, p_ask FROM reference_prices
                      WHERE crop_id = ? AND grade = ? AND date > ? ORDER BY date`, cropId, grade, addDays(this.today(), -days));
  }

  // ---------------------------------------------------------------- listings
  createListing(supplierId, { cropId, grade, qtyKg, askPrice: ask, harvestDate, haggleFloor = null, shelfDays = 7 }) {
    const s = this.user(supplierId);
    if (s.role !== 'supplier') throw new AppError('Only suppliers can list produce');
    if (!GRADES.includes(grade)) throw new AppError('Grade must be A or B');
    if (!(qtyKg > 0) || !(ask > 0)) throw new AppError('Quantity and asking price must be positive');
    const today = this.today();
    const harvest = harvestDate || today;
    const id = this.insert(
      `INSERT INTO listings(supplier_id, crop_id, grade, qty_kg, qty_left, ask_price, haggle_floor, harvest_date, listed_on, expires_on)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      supplierId, cropId, grade, qtyKg, qtyKg, round2(ask), haggleFloor == null || haggleFloor === '' ? null : round2(haggleFloor),
      harvest, today, addDays(harvest, shelfDays));
    return this.listing(id);
  }
  listing(id) {
    const l = this.one(`SELECT l.*, c.name AS crop, u.name AS supplier FROM listings l
                         JOIN crops c ON c.id = l.crop_id JOIN users u ON u.id = l.supplier_id WHERE l.id = ?`, id);
    if (!l) throw new AppError(`Listing ${id} not found`, 404);
    return l;
  }
  listings({ supplierId = null, activeOnly = true } = {}) {
    const where = [];
    const p = [];
    if (supplierId) { where.push('l.supplier_id = ?'); p.push(supplierId); }
    if (activeOnly) { where.push("l.status = 'active' AND l.qty_left > 0"); }
    const listings = this.all(`SELECT l.*, c.name AS crop, u.name AS supplier, u.area FROM listings l
                       JOIN crops c ON c.id = l.crop_id JOIN users u ON u.id = l.supplier_id
                       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY l.id DESC`, ...p);
    return listings.map(({ haggle_floor, ...l }) => (supplierId ? { ...l, haggle_floor } : l)); // floor is hidden from buyers
  }
  activeListings(cropId, grade, date) {
    return this.all(`SELECT * FROM listings WHERE crop_id = ? AND grade = ? AND status = 'active'
                      AND qty_left > 0 AND expires_on >= ?`, cropId, grade, date);
  }
  withdrawListing(id, supplierId) {
    const l = this.listing(id);
    if (l.supplier_id !== supplierId) throw new AppError('Not your listing', 403);
    this.run("UPDATE listings SET status = 'withdrawn' WHERE id = ?", id);
  }

  // ---------------------------------------------------------------- ratings
  finishedAssignments(supplierId) {
    return this.all(`SELECT status, due_date AS dueDate, delivered_on AS deliveredOn, qty_kg AS qtyKg,
                            delivered_kg AS deliveredKg, accepted_kg AS acceptedKg, closed_on AS closedOn
                       FROM assignments WHERE supplier_id = ? AND status IN (${inList(FINAL_STATUSES)})`, supplierId);
  }
  supplierRating(supplierId) {
    return supplierRating(this.finishedAssignments(supplierId), this.today(), this.config());
  }

  // ---------------------------------------------------------------- matching
  resolveNeedDate(kind, requested) {
    const cfg = this.config();
    const earliest = addDays(this.today(), 1); // orders close the day before the trip
    if (kind === 'ondemand' || !requested) return nextTripDay(earliest, cfg.tripWeekdays);
    if (requested < earliest) throw new AppError(`Orders close the day before delivery; earliest date is ${earliest}`);
    return nextTripDay(requested, cfg.tripWeekdays);
  }

  candidates({ cropId, grade, needDate, buyer, pRef, exclude = [] }) {
    const cfg = this.config();
    const maxAsk = pRef * (1 + cfg.maxAskOverRef);
    const rows = this.all(
      `SELECT l.id AS listingId, l.supplier_id AS supplierId, l.ask_price AS ask, l.qty_left AS available,
              u.lat, u.lng, u.name AS supplierName
         FROM listings l JOIN users u ON u.id = l.supplier_id
        WHERE l.crop_id = ? AND l.grade = ? AND l.status = 'active' AND l.qty_left > 0
          AND l.harvest_date <= ? AND l.expires_on >= ? AND l.ask_price <= ?`,
      cropId, grade, needDate, needDate, maxAsk)
      .filter((r) => !exclude.includes(r.supplierId));
    const ratings = new Map();
    return rows.map((r) => {
      if (!ratings.has(r.supplierId)) ratings.set(r.supplierId, this.supplierRating(r.supplierId));
      const rating = ratings.get(r.supplierId);
      const distanceKm = buyer.lat != null && r.lat != null ? round2(haversineKm(r, buyer)) : 0;
      return { ...r, distanceKm, reliability: reliabilityFor(rating, cfg), tier: rating.tier, isNew: rating.tier === 'New' };
    });
  }

  /** Prices and matches order lines without saving anything. */
  quote(buyerId, { kind = 'ondemand', needDate = null, lines = [] }) {
    const cfg = this.config();
    const buyer = this.user(buyerId);
    if (buyer.role !== 'buyer') throw new AppError('Only buyers can order');
    if (!lines.length) throw new AppError('Add at least one item');
    const date = this.resolveNeedDate(kind, needDate);
    const quoted = lines.map((line) => {
      const qty = Number(line.qtyKg);
      if (!(qty > 0)) throw new AppError('Quantity must be positive');
      const pRef = this.refPrice(line.cropId, line.grade);
      const unit = buyerUnitPrice(pRef, cfg);
      const { allocations, unfilled } = allocate(this.candidates({ cropId: line.cropId, grade: line.grade, needDate: date, buyer, pRef }), qty, cfg);
      const assigned = round2(qty - unfilled);
      return { ...line, qtyKg: qty, pRef, unit, allocations, unfilled, assigned, total: round2(assigned * unit.buyer) };
    });
    const total = round2(quoted.reduce((s, l) => s + l.total, 0));
    const credit = Math.min(this.balance(`buyer:${buyerId}`), total);
    return { needDate: date, kind, lines: quoted, total, creditApplied: round2(credit), toPay: round2(total - credit) };
  }

  /**
   * Places an order: locks prices, assigns suppliers, takes prepayment into escrow.
   * @param payment { method: 'simulated' } or { method: 'paypal', amount, ref } (amount already captured)
   */
  createOrder(buyerId, req, payment = { method: 'simulated' }) {
    return this.tx(() => {
      const q = this.quote(buyerId, req);
      if (q.total <= 0) throw new AppError('No supplier can fill this order for that date. Try another date or crop.');
      const orderId = this.insert('INSERT INTO orders(buyer_id, kind, need_date, created_on, paid_total, payment_method, payment_ref) VALUES (?, ?, ?, ?, ?, ?, ?)',
        buyerId, q.kind, q.needDate, this.today(), q.total, payment.method, payment.ref ?? null);
      for (const line of q.lines) {
        if (line.assigned <= 0) continue;
        const lineId = this.insertLine(orderId, line.cropId, line.grade, line.qtyKg, line.assigned, line.pRef, line.unit);
        for (const a of line.allocations) {
          this.createAssignment({ lineId, supplierId: a.supplierId, listingId: a.listingId, qty: a.qty, farmerPrice: line.unit.farmer, dueDate: q.needDate, score: a.score });
        }
      }
      this.takePayment(buyerId, orderId, q.total, payment);
      this.notify(buyerId, `Order #${orderId} placed for ${q.needDate}: ₱${q.total.toLocaleString()} prepaid${payment.method === 'paypal' ? ' via PayPal' : ''}.`);
      return this.order(orderId);
    });
  }

  insertLine(orderId, cropId, grade, qtyRequested, qtyAssigned, pRef, unit) {
    return this.insert(`INSERT INTO order_lines(order_id, crop_id, grade, qty_requested, qty_assigned, p_ref, farmer_price,
                          transport_price, commission_price, buyer_unit_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    orderId, cropId, grade, qtyRequested, qtyAssigned, pRef, unit.farmer, unit.transport, unit.commission, unit.buyer);
  }

  createAssignment({ lineId, supplierId, listingId, qty, farmerPrice, dueDate, score = null, replacesId = null }) {
    const l = this.listing(listingId);
    if (l.qty_left < qty - 1e-9) throw new AppError('Listing no longer has enough stock');
    this.run('UPDATE listings SET qty_left = round(qty_left - ?, 2) WHERE id = ?', qty, listingId);
    const id = this.insert(`INSERT INTO assignments(line_id, supplier_id, listing_id, qty_kg, farmer_price, due_date, match_score, replaces_id, created_on)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    lineId, supplierId, listingId, qty, farmerPrice, dueDate, score, replacesId, this.today());
    this.assignTrip(id);
    this.notify(supplierId, `New pickup: ${qty} kg ${l.crop} (grade ${l.grade}) for ${dueDate} at ₱${farmerPrice}/kg net. Assignment #${id}.`);
    return id;
  }

  takePayment(buyerId, orderId, total, payment = { method: 'simulated' }) {
    const credit = Math.min(this.balance(`buyer:${buyerId}`), total);
    const due = round2(total - credit);
    this.transfer(`buyer:${buyerId}`, 'escrow', credit, 'credit_applied', { orderId });
    if (payment.method === 'paypal') {
      // The money was captured before this order existed: it must match to the centavo.
      if (Math.abs(round2(payment.amount) - due) > 0.009) {
        throw new AppError(`Paid amount ₱${payment.amount} does not match the amount due ₱${due} (prices or wallet credit changed)`, 409);
      }
      this.transfer('ext:paypal', 'escrow', due, 'buyer_payment', { orderId, memo: `PayPal capture ${payment.ref}` });
    } else {
      this.transfer('ext:gcash', 'escrow', due, 'buyer_payment', { orderId, memo: 'Prepaid via GCash/Maya (simulated)' });
    }
  }

  // ---------------------------------------------------------------- external checkout (PayPal)
  /** Prices the cart and records a pending checkout; the order is created only after capture. */
  startCheckout(buyerId, req, provider) {
    const q = this.quote(buyerId, req);
    if (q.total <= 0) throw new AppError('No supplier can fill this order for that date. Try another date or crop.');
    if (q.toPay <= 0) throw new AppError('Your wallet credit covers this order: place it without PayPal');
    const id = this.insert('INSERT INTO payment_intents(buyer_id, provider, request_json, amount, created_on) VALUES (?, ?, ?, ?, ?)',
      buyerId, provider, JSON.stringify({ kind: q.kind, needDate: req.needDate ?? null, lines: req.lines }), q.toPay, this.today());
    return { intentId: id, amount: q.toPay, quote: q };
  }
  setIntentProviderOrder(intentId, providerOrderId) {
    this.run('UPDATE payment_intents SET provider_order_id = ? WHERE id = ?', providerOrderId, intentId);
  }
  intentByProviderOrder(providerOrderId) {
    const i = this.one('SELECT * FROM payment_intents WHERE provider_order_id = ?', providerOrderId);
    if (!i) throw new AppError('Unknown payment', 404);
    return i;
  }
  /** Moves an intent from one status to another; false if someone else got there first. */
  claimIntent(intentId, from, to) {
    return this.run('UPDATE payment_intents SET status = ? WHERE id = ? AND status = ?', to, intentId, from).changes === 1;
  }
  failIntent(intentId, status, error, captureId = null) {
    this.run('UPDATE payment_intents SET status = ?, error = ?, capture_id = COALESCE(?, capture_id) WHERE id = ?', status, error, captureId, intentId);
  }
  intent(intentId) { return this.one('SELECT * FROM payment_intents WHERE id = ?', intentId); }

  /** Admin users get every sales notification. */
  notifyAdmins(text) {
    for (const a of this.users('admin')) this.notify(a.id, text);
  }

  /**
   * Stores one payment event for the sales feed and notifies admins.
   * @returns false when the event was already stored (PayPal retries deliveries).
   */
  recordPaymentEvent({ id, provider = 'paypal', source, eventType, resourceId = null, providerOrderId = null, amount = null, currency = null, orderId = null, summary = null, payload = null, notify = true }) {
    const r = this.run(`INSERT OR IGNORE INTO payment_events(id, provider, source, event_type, resource_id, provider_order_id, amount, currency, order_id, summary, received_at, payload_json)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, provider, source, eventType, resourceId, providerOrderId, amount, currency, orderId, summary, new Date().toISOString(), payload ? JSON.stringify(payload) : null);
    if (r.changes === 0) return false;
    if (!notify) return true;
    const money = amount != null ? ` ${currency || ''} ${Number(amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}` : '';
    this.notifyAdmins(`PayPal ${eventType}${money}${orderId ? ` · order #${orderId}` : ''}${summary ? ` · ${summary}` : ''}`);
    return true;
  }

  paymentEvents(limit = 100) {
    return this.all(`SELECT e.*, u.name AS buyer FROM payment_events e
                       LEFT JOIN orders o ON o.id = e.order_id LEFT JOIN users u ON u.id = o.buyer_id
                      ORDER BY e.received_at DESC LIMIT ?`, limit)
      .map(({ payload_json, ...e }) => e);
  }

  /** Payment captured: create the order (prices are re-checked against what was paid). */
  completeCheckout(intentId, { amount, captureId }) {
    return this.tx(() => {
      const i = this.one('SELECT * FROM payment_intents WHERE id = ?', intentId);
      const order = this.createOrder(i.buyer_id, JSON.parse(i.request_json), { method: i.provider, amount, ref: captureId });
      this.run("UPDATE payment_intents SET status = 'paid', capture_id = ?, order_id = ? WHERE id = ?", captureId, order.id, intentId);
      // Every sale lands in the sales feed straight away; no webhook needed for our own checkouts.
      this.recordPaymentEvent({
        id: `checkout:${captureId}`, provider: i.provider, source: 'checkout', eventType: 'SALE',
        resourceId: captureId, providerOrderId: i.provider_order_id, amount, currency: 'PHP', orderId: order.id,
        summary: `${order.buyer} paid for delivery ${order.need_date}`,
      });
      return order;
    });
  }

  order(id) {
    const o = this.one('SELECT o.*, u.name AS buyer FROM orders o JOIN users u ON u.id = o.buyer_id WHERE o.id = ?', id);
    if (!o) throw new AppError(`Order ${id} not found`, 404);
    o.lines = this.all('SELECT l.*, c.name AS crop FROM order_lines l JOIN crops c ON c.id = l.crop_id WHERE l.order_id = ?', id);
    for (const line of o.lines) line.assignments = this.assignments({ lineId: line.id });
    return o;
  }
  orders({ buyerId = null } = {}) {
    const ids = buyerId
      ? this.all('SELECT id FROM orders WHERE buyer_id = ? ORDER BY id DESC', buyerId)
      : this.all('SELECT id FROM orders ORDER BY id DESC LIMIT 200');
    return ids.map((r) => this.order(r.id));
  }

  assignment(id) {
    const a = this.assignments({ id })[0];
    if (!a) throw new AppError(`Assignment ${id} not found`, 404);
    return a;
  }
  assignments({ id = null, lineId = null, supplierId = null, driverId = null, buyerId = null, status = null } = {}) {
    const where = [];
    const p = [];
    if (id) { where.push('a.id = ?'); p.push(id); }
    if (lineId) { where.push('a.line_id = ?'); p.push(lineId); }
    if (supplierId) { where.push('a.supplier_id = ?'); p.push(supplierId); }
    if (driverId) { where.push('t.driver_id = ?'); p.push(driverId); }
    if (buyerId) { where.push('o.buyer_id = ?'); p.push(buyerId); }
    if (status) { where.push(`a.status IN (${inList([].concat(status))})`); }
    return this.all(
      `SELECT a.*, l.order_id, l.crop_id, l.grade, l.buyer_unit_price, l.farmer_price AS line_farmer_price, c.name AS crop,
              s.name AS supplier, s.area AS supplier_area, o.buyer_id, b.name AS buyer, b.area AS buyer_area,
              t.driver_id, d.name AS driver, t.kind AS trip_kind
         FROM assignments a
         JOIN order_lines l ON l.id = a.line_id JOIN orders o ON o.id = l.order_id
         JOIN crops c ON c.id = l.crop_id JOIN users s ON s.id = a.supplier_id JOIN users b ON b.id = o.buyer_id
         LEFT JOIN trips t ON t.id = a.trip_id LEFT JOIN users d ON d.id = t.driver_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.due_date DESC, a.id DESC`, ...p);
  }

  // ---------------------------------------------------------------- logistics
  /** Contracted byahero trips on every trip day for the next two weeks. */
  generateTrips(days = 14) {
    const cfg = this.config();
    const drivers = this.all("SELECT * FROM users WHERE role = 'driver' AND business_type = 'contracted' ORDER BY id");
    if (!drivers.length) return;
    for (let i = 0; i <= days; i++) {
      const date = addDays(this.today(), i);
      if (!cfg.tripWeekdays.includes(new Date(`${date}T00:00:00Z`).getUTCDay())) continue;
      if (this.one("SELECT 1 FROM trips WHERE date = ? AND kind = 'contracted'", date)) continue;
      const driver = drivers[Math.floor(diffDays(date, '2026-01-01') / 2) % drivers.length];
      this.insert(`INSERT INTO trips(driver_id, kind, from_area, to_area, date, capacity_kg, rate_per_kg)
                   VALUES (?, 'contracted', ?, ?, ?, ?, ?)`, driver.id, driver.area || 'Benguet', 'Metro Manila', date,
      cfg.contractedTripCapacityKg, cfg.transportPerKg);
    }
  }

  tripLoad(tripId) {
    return this.one(`SELECT COALESCE(SUM(qty_kg), 0) AS kg FROM assignments WHERE trip_id = ?
                      AND status NOT IN ('replaced','failed')`, tripId).kg;
  }

  /** Puts an assignment on a contracted trip, or a pasabuy backload trip (Release 2). */
  assignTrip(assignmentId) {
    const a = this.one('SELECT * FROM assignments WHERE id = ?', assignmentId);
    const kinds = this.config().release2 ? ['contracted', 'pasabuy'] : ['contracted'];
    for (const kind of kinds) {
      const trips = this.all("SELECT * FROM trips WHERE date = ? AND kind = ? AND status = 'open' ORDER BY id", a.due_date, kind);
      const trip = trips.find((t) => t.capacity_kg - this.tripLoad(t.id) >= a.qty_kg);
      if (trip) {
        this.run('UPDATE assignments SET trip_id = ? WHERE id = ?', trip.id, assignmentId);
        this.notify(trip.driver_id, `Pickup added to your ${trip.date} trip: assignment #${assignmentId}, ${a.qty_kg} kg.`);
        return trip.id;
      }
    }
    return null;
  }

  trips({ driverId = null, from = null } = {}) {
    const where = [];
    const p = [];
    if (driverId) { where.push('t.driver_id = ?'); p.push(driverId); }
    if (from) { where.push('t.date >= ?'); p.push(from); }
    return this.all(`SELECT t.*, u.name AS driver,
                            (SELECT COALESCE(SUM(qty_kg),0) FROM assignments a WHERE a.trip_id = t.id AND a.status NOT IN ('replaced','failed')) AS load_kg
                       FROM trips t JOIN users u ON u.id = t.driver_id
                      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t.date, t.id`, ...p);
  }

  /** Release 2: an independent driver posts an empty return trip (backload). */
  createPasabuyTrip(driverId, { fromArea, toArea, date, capacityKg }) {
    const cfg = this.config();
    if (!cfg.release2) throw new AppError('Pasabuy trips are a Release 2 feature (disabled)');
    const d = this.user(driverId);
    if (d.role !== 'driver') throw new AppError('Only drivers can post trips');
    if (!(capacityKg > 0)) throw new AppError('Capacity must be positive');
    if (!date || date < this.today()) throw new AppError('Trip date must be today or later');
    return this.tx(() => {
      const id = this.insert(`INSERT INTO trips(driver_id, kind, from_area, to_area, date, capacity_kg, rate_per_kg)
                              VALUES (?, 'pasabuy', ?, ?, ?, ?, ?)`, driverId, fromArea, toArea, date, capacityKg, cfg.transportPerKg);
      // Fill the trip with any assignments for that date that have no transport yet.
      const waiting = this.all(`SELECT id FROM assignments WHERE trip_id IS NULL AND due_date = ?
                                 AND status IN (${inList(OPEN_STATUSES)}) ORDER BY id`, date);
      for (const w of waiting) this.assignTrip(w.id);
      return this.trips({ driverId }).find((t) => t.id === id);
    });
  }

  setTrip(assignmentId, tripId) {
    const t = this.one('SELECT * FROM trips WHERE id = ?', tripId);
    if (!t) throw new AppError('Trip not found', 404);
    this.run('UPDATE assignments SET trip_id = ? WHERE id = ?', tripId, assignmentId);
    this.notify(t.driver_id, `Admin added assignment #${assignmentId} to your ${t.date} trip.`);
  }

  // ---------------------------------------------------------------- order workflow
  pickup(assignmentId, { pickedKg, photo = null }) {
    const a = this.assignment(assignmentId);
    if (a.status !== 'assigned') throw new AppError(`Cannot pick up an assignment that is ${a.status}`);
    if (!(pickedKg >= 0)) throw new AppError('Enter the weighed quantity');
    this.run("UPDATE assignments SET status = 'picked_up', picked_kg = ?, picked_on = ?, pickup_photo = ? WHERE id = ?",
      pickedKg, this.today(), photo, assignmentId);
    this.notify(a.buyer_id, `Assignment #${assignmentId} (${a.crop}) picked up at the hub: ${pickedKg} kg weighed.`);
    return this.assignment(assignmentId);
  }

  deliver(assignmentId, { deliveredKg, photo = null }) {
    const a = this.assignment(assignmentId);
    if (a.status !== 'picked_up') throw new AppError(`Cannot deliver an assignment that is ${a.status}`);
    if (!(deliveredKg >= 0)) throw new AppError('Enter the delivered quantity');
    const today = this.today();
    const daysLate = Math.max(0, diffDays(today, a.due_date));
    const cut = lateCut(daysLate, this.config());
    this.run(`UPDATE assignments SET status = 'delivered', delivered_kg = ?, delivered_on = ?, delivery_photo = ?,
              days_late = ?, price_cut = ? WHERE id = ?`, deliveredKg, today, photo, daysLate, cut, assignmentId);
    this.notify(a.buyer_id, `Delivered: assignment #${assignmentId}, ${deliveredKg} kg ${a.crop}. Please confirm within 2 hours.`);
    return this.assignment(assignmentId);
  }

  /** Buyer confirms quantity and quality; releases escrow. */
  confirm(assignmentId, { acceptedKg }) {
    return this.tx(() => {
      const cfg = this.config();
      const a = this.assignment(assignmentId);
      if (a.status !== 'delivered') throw new AppError(`Cannot confirm an assignment that is ${a.status}`);
      const accepted = round2(Math.max(0, Math.min(Number(acceptedKg), a.delivered_kg, a.qty_kg)));
      const line = this.one('SELECT * FROM order_lines WHERE id = ?', a.line_id);
      const s = settle({
        heldKg: a.qty_kg, acceptedKg: accepted, lineFarmerPrice: line.farmer_price,
        assignmentFarmerPrice: a.farmer_price, transport: line.transport_price, cut: a.price_cut,
      }, cfg);
      const refs = { orderId: line.order_id, assignmentId };
      this.transfer('escrow', `buyer:${a.buyer_id}`, s.refund, 'refund', { ...refs, memo: 'Short, rejected or late-cut amount' });
      if (s.gap > 0) this.transfer('reserve', 'escrow', s.gap, 'price_gap', { ...refs, memo: 'Replacement cost more than locked price' });
      this.transfer('escrow', `farmer:${a.supplier_id}`, s.farmerPay, 'farmer_earning', refs);
      this.transfer('escrow', a.driver_id ? `driver:${a.driver_id}` : 'transport:pool', s.transport, 'transport', refs);
      this.transfer('escrow', 'revenue', s.commission, 'commission', refs);
      if (s.gap < 0) this.transfer('escrow', 'revenue', -s.gap, 'price_gap_surplus', refs);
      this.transfer('revenue', 'reserve', s.reserveContribution, 'reserve_contribution', refs);
      this.transfer('revenue', 'fees', s.paymentFee, 'payment_fee', refs);
      this.run("UPDATE assignments SET status = 'confirmed', accepted_kg = ?, confirmed_on = ?, closed_on = ? WHERE id = ?",
        accepted, this.today(), this.today(), assignmentId);
      this.notify(a.supplier_id, `Assignment #${assignmentId} confirmed: ${accepted} kg accepted, ₱${s.farmerPay.toLocaleString()} payout within 24–48 h.`);
      this.closeOrderIfDone(line.order_id);
      return { assignment: this.assignment(assignmentId), settlement: s };
    });
  }

  /** Supplier reports that the delivery date moves; the price cut applies at once. */
  reportDelay(assignmentId, supplierId, days) {
    const a = this.assignment(assignmentId);
    if (a.supplier_id !== supplierId) throw new AppError('Not your assignment', 403);
    if (!OPEN_STATUSES.includes(a.status)) throw new AppError(`Assignment is ${a.status}`);
    const d = Math.max(1, Math.round(days));
    const expected = addDays(a.due_date, d);
    const cut = lateCut(d, this.config());
    this.run('UPDATE assignments SET expected_date = ?, days_late = ?, price_cut = ?, late_decision = NULL WHERE id = ?',
      expected, d, cut, assignmentId);
    this.notify(a.buyer_id, `Supplier delay on assignment #${assignmentId} (${a.crop}): new date ${expected}, price cut ${Math.round(cut * 100)}%. Accept the new date or ask us to re-source.`);
    return this.assignment(assignmentId);
  }

  /** Buyer decides on a late assignment: wait (accept the new date) or resource. */
  lateDecision(assignmentId, buyerId, decision) {
    const a = this.assignment(assignmentId);
    if (a.buyer_id !== buyerId) throw new AppError('Not your order', 403);
    if (!OPEN_STATUSES.includes(a.status) || !(a.days_late > 0)) throw new AppError('This assignment is not late');
    if (decision === 'wait') {
      this.run("UPDATE assignments SET late_decision = 'wait' WHERE id = ?", assignmentId);
      this.notify(a.supplier_id, `Buyer accepted the new date for assignment #${assignmentId}; price cut ${Math.round(a.price_cut * 100)}% applies.`);
      return { assignment: this.assignment(assignmentId) };
    }
    if (decision === 'resource') return this.resource(assignmentId);
    throw new AppError('Decision must be wait or resource');
  }

  /** Re-runs matching without the late supplier. */
  resource(assignmentId) {
    return this.tx(() => {
      const cfg = this.config();
      const a = this.assignment(assignmentId);
      if (!OPEN_STATUSES.includes(a.status)) throw new AppError(`Assignment is ${a.status}`);
      const line = this.one('SELECT * FROM order_lines WHERE id = ?', a.line_id);
      const buyer = this.user(a.buyer_id);
      const needDate = this.resolveNeedDate('ondemand');
      const pRef = this.refPrice(line.crop_id, line.grade);
      const exclude = [a.supplier_id, ...this.all('SELECT supplier_id FROM assignments WHERE line_id = ? AND status IN (\'replaced\',\'failed\')', a.line_id).map((r) => r.supplier_id)];
      const { allocations, unfilled } = allocate(this.candidates({ cropId: line.crop_id, grade: line.grade, needDate, buyer, pRef, exclude }), a.qty_kg, cfg);

      const newIds = allocations.map((al) => this.createAssignment({
        lineId: a.line_id, supplierId: al.supplierId, listingId: al.listingId, qty: al.qty,
        farmerPrice: round2(pRef), dueDate: needDate, score: al.score, replacesId: a.id,
      }));
      const today = this.today();
      this.run('UPDATE assignments SET status = ?, late_decision = \'resource\', closed_on = ? WHERE id = ?',
        newIds.length ? 'replaced' : 'failed', today, a.id);

      let credit = 0;
      if (unfilled > 0) {
        const value = round2(unfilled * line.buyer_unit_price);
        this.transfer('escrow', `buyer:${a.buyer_id}`, value, 'refund', { orderId: line.order_id, assignmentId: a.id, memo: 'No replacement found' });
        const already = this.one("SELECT COALESCE(SUM(amount),0) AS s FROM transfers WHERE kind = 'penalty_credit' AND order_id = ?", line.order_id).s;
        credit = Math.max(0, Math.min(noReplacementCredit(value, cfg), cfg.penaltyCapPerOrder - already));
        this.transfer('reserve', `buyer:${a.buyer_id}`, credit, 'penalty_credit', { orderId: line.order_id, assignmentId: a.id, memo: '10% credit: no replacement' });
        this.run('UPDATE order_lines SET qty_assigned = round(qty_assigned - ?, 2) WHERE id = ?', unfilled, line.id);
      }
      const msg = newIds.length
        ? `Re-sourced assignment #${a.id}: ${allocations.map((x) => `${x.qty} kg from ${x.supplierName}`).join(', ')} for ${needDate}, at your original price.`
        : '';
      const failMsg = unfilled > 0 ? ` ${unfilled} kg could not be replaced: refunded plus ₱${credit} credit.` : '';
      this.notify(a.buyer_id, (msg + failMsg).trim());
      this.notify(a.supplier_id, `Assignment #${a.id} was ${newIds.length ? 'given to another supplier' : 'cancelled'} because it was late. Your rating is affected.`);
      this.closeOrderIfDone(line.order_id);
      return { replacedBy: newIds, unfilled, credit, needDate };
    });
  }

  closeOrderIfDone(orderId) {
    const open = this.one(`SELECT COUNT(*) AS n FROM assignments a JOIN order_lines l ON l.id = a.line_id
                            WHERE l.order_id = ? AND a.status NOT IN (${inList(FINAL_STATUSES)})`, orderId).n;
    if (open === 0) this.run("UPDATE orders SET status = 'closed' WHERE id = ?", orderId);
  }

  // ---------------------------------------------------------------- scheduled jobs
  /** Hourly late-order check (run on demand and at each day change). */
  runLateCheck() {
    const cfg = this.config();
    const today = this.today();
    const late = this.all(`SELECT * FROM assignments WHERE status IN (${inList(OPEN_STATUSES)}) AND due_date < ?`, today);
    const result = { flagged: 0, autoResourced: 0 };
    for (const a of late) {
      const days = Math.max(diffDays(today, a.due_date), a.expected_date ? diffDays(a.expected_date, a.due_date) : 0);
      const cut = lateCut(days, cfg);
      if (days > a.days_late) {
        this.run('UPDATE assignments SET days_late = ?, price_cut = ? WHERE id = ?', days, cut, a.id);
        result.flagged++;
        if (a.days_late === 0) {
          const full = this.assignment(a.id);
          this.notify(full.buyer_id, `Assignment #${a.id} (${full.crop}) is late. Price cut is now ${Math.round(cut * 100)}%. Wait or re-source?`);
          this.notify(a.supplier_id, `Assignment #${a.id} is late. Your price drops ${Math.round(cfg.lateCutPerDay * 100)}% a day.`);
        }
      }
      // At the price-cut cap with no buyer decision, re-source automatically.
      if (cut >= cfg.lateCutCap && a.late_decision == null) {
        this.resource(a.id);
        result.autoResourced++;
      }
    }
    return result;
  }

  /** Moves the platform clock forward one day and runs the daily jobs. */
  advanceDay() {
    return this.tx(() => {
      const prev = this.today();
      const today = addDays(prev, 1);
      this.setSetting('today', today);
      const summary = { date: today };

      // Unconfirmed deliveries from earlier days are auto-confirmed as delivered.
      const pending = this.all("SELECT id, delivered_kg FROM assignments WHERE status = 'delivered' AND delivered_on < ?", today);
      for (const p of pending) this.confirm(p.id, { acceptedKg: p.delivered_kg });
      summary.autoConfirmed = pending.length;

      // Farmer and driver payouts (24–48 h after confirmation).
      const accts = this.all(`SELECT DISTINCT to_acct AS acct FROM transfers WHERE to_acct LIKE 'farmer:%' OR to_acct LIKE 'driver:%'`);
      let paid = 0;
      for (const { acct } of accts) {
        const bal = this.balance(acct);
        if (bal > 0) { this.transfer(acct, 'ext:gcash', bal, 'payout', { memo: 'GCash payout (simulated)' }); paid += bal; this.notify(Number(acct.split(':')[1]), `Payout sent: ₱${bal.toLocaleString()}.`); }
      }
      summary.payouts = round2(paid);

      this.run("UPDATE listings SET status = 'expired' WHERE status = 'active' AND expires_on < ?", today);
      this.simulateMarketFeed(today);
      summary.prices = this.computeReferencePrices(today).length;
      Object.assign(summary, this.runLateCheck());
      this.generateTrips();
      summary.referrals = this.payReferrals();
      return summary;
    });
  }

  /** Stand-in for the DA price-monitoring feed: small random walk from the last price. */
  simulateMarketFeed(date) {
    for (const crop of this.crops()) {
      for (const grade of GRADES) {
        if (this.one('SELECT 1 FROM market_prices WHERE crop_id = ? AND grade = ? AND date = ?', crop.id, grade, date)) continue;
        const last = this.marketPrice(crop.id, grade, date);
        if (last == null) continue;
        const drift = (this.random() - 0.5) * 0.06; // ±3%
        this.setMarketPrice(crop.id, grade, date, last * (1 + drift), 'simulated DA feed');
      }
    }
  }

  payReferrals() {
    const cfg = this.config();
    const due = this.all(`SELECT u.id, u.referred_by FROM users u
                           WHERE u.role = 'buyer' AND u.referred_by IS NOT NULL AND u.referral_paid = 0
                             AND (SELECT COUNT(*) FROM orders o WHERE o.buyer_id = u.id AND o.status = 'closed') >= ?`, cfg.referralOrders);
    for (const r of due) {
      this.transfer('marketing', `buyer:${r.referred_by}`, cfg.referralCredit, 'referral_credit', { memo: `Referral of buyer ${r.id}` });
      this.run('UPDATE users SET referral_paid = 1 WHERE id = ?', r.id);
      this.notify(r.referred_by, `Referral credit: ₱${cfg.referralCredit} added to your wallet.`);
    }
    return due.length;
  }

  // ---------------------------------------------------------------- haggle (Release 2)
  requireRelease2() { if (!this.config().release2) throw new AppError('Haggling is a Release 2 feature (disabled)'); }

  startHaggle(buyerId, { listingId, qtyKg, needDate, buyerCeiling = null, price }) {
    this.requireRelease2();
    return this.tx(() => {
      const l = this.listing(listingId);
      const buyer = this.user(buyerId);
      if (buyer.role !== 'buyer') throw new AppError('Only buyers can haggle');
      if (!(qtyKg > 0) || qtyKg > l.qty_left) throw new AppError(`Quantity must be between 1 and ${l.qty_left} kg`);
      const date = this.resolveNeedDate('preorder', needDate || null);
      if (l.harvest_date > date || l.expires_on < date) throw new AppError('This listing is not available for that date');
      const pRef = this.refPrice(l.crop_id, l.grade);
      const id = this.insert(`INSERT INTO haggles(listing_id, buyer_id, qty_kg, need_date, buyer_ceiling, p_ref, created_on)
                              VALUES (?, ?, ?, ?, ?, ?, ?)`, listingId, buyerId, qtyKg, date,
      buyerCeiling === '' || buyerCeiling == null ? null : Number(buyerCeiling), pRef, this.today());
      this.notify(l.supplier_id, `New haggle #${id} on your ${l.crop} listing: ${qtyKg} kg.`);
      return this.haggleOffer(id, buyerId, Number(price));
    });
  }

  haggle(id) {
    const h = this.one(`SELECT h.*, l.supplier_id, l.ask_price, l.haggle_floor, c.name AS crop, l.grade,
                               s.name AS supplier, b.name AS buyer
                          FROM haggles h JOIN listings l ON l.id = h.listing_id JOIN crops c ON c.id = l.crop_id
                          JOIN users s ON s.id = l.supplier_id JOIN users b ON b.id = h.buyer_id WHERE h.id = ?`, id);
    if (!h) throw new AppError('Haggle not found', 404);
    h.offers = this.all('SELECT * FROM haggle_offers WHERE haggle_id = ? ORDER BY id', id);
    h.minOffer = minOffer(h.p_ref, this.config());
    h.canMeetHalfway = h.status === 'open' && canMeetHalfway(h.offers, this.config());
    h.halfwayPrice = h.canMeetHalfway ? meetHalfwayPrice(h.offers) : null;
    return h;
  }

  /** Haggles visible to a user, with the other side's hidden limit removed. */
  haggles(userId) {
    const u = this.user(userId);
    const rows = u.role === 'buyer'
      ? this.all('SELECT id FROM haggles WHERE buyer_id = ? ORDER BY id DESC', userId)
      : this.all('SELECT h.id FROM haggles h JOIN listings l ON l.id = h.listing_id WHERE l.supplier_id = ? ORDER BY h.id DESC', userId);
    return rows.map((r) => {
      const h = this.haggle(r.id);
      if (u.role === 'buyer') delete h.haggle_floor; else delete h.buyer_ceiling;
      return h;
    });
  }

  sideOf(h, userId) {
    if (userId === h.buyer_id) return 'buyer';
    if (userId === h.supplier_id) return 'supplier';
    throw new AppError('Not part of this haggle', 403);
  }

  haggleOffer(id, userId, price) {
    this.requireRelease2();
    return this.tx(() => {
      const cfg = this.config();
      const h = this.haggle(id);
      if (h.status !== 'open') throw new AppError(`Haggle is ${h.status}`);
      const side = this.sideOf(h, userId);
      const ev = evaluateOffer({ side, price, pRef: h.p_ref, supplierFloor: h.haggle_floor, buyerCeiling: h.buyer_ceiling, offers: h.offers }, cfg);
      if (!ev.ok) throw new AppError(ev.error);
      this.insert('INSERT INTO haggle_offers(haggle_id, side, price) VALUES (?, ?, ?)', id, side, ev.price);
      if (ev.accepted) return this.finalizeHaggle(id, ev.price);
      this.notify(side === 'buyer' ? h.supplier_id : h.buyer_id, `Haggle #${id}: new offer ₱${ev.price}/kg.`);
      return this.haggle(id);
    });
  }

  haggleAccept(id, userId) {
    this.requireRelease2();
    const h = this.haggle(id);
    const side = this.sideOf(h, userId);
    const last = h.offers[h.offers.length - 1];
    if (!last || last.side === side) throw new AppError('No offer from the other side to accept');
    return this.tx(() => this.finalizeHaggle(id, last.price));
  }

  haggleHalfway(id, userId) {
    this.requireRelease2();
    return this.tx(() => {
      const h = this.haggle(id);
      this.sideOf(h, userId);
      if (!h.canMeetHalfway) throw new AppError('Meet halfway is available after two offers, one from each side');
      return this.finalizeHaggle(id, h.halfwayPrice);
    });
  }

  haggleCancel(id, userId) {
    const h = this.haggle(id);
    this.sideOf(h, userId);
    if (h.status !== 'open') throw new AppError(`Haggle is ${h.status}`);
    this.run("UPDATE haggles SET status = 'cancelled' WHERE id = ?", id);
    return this.haggle(id);
  }

  /** Agreed haggle -> order assigned directly to that supplier at the agreed price. */
  finalizeHaggle(id, price) {
    const cfg = this.config();
    const h = this.haggle(id);
    const l = this.listing(h.listing_id);
    const qty = Math.min(h.qty_kg, l.qty_left);
    if (qty <= 0) throw new AppError('Listing is sold out');
    const unit = { farmer: price, transport: cfg.transportPerKg, commission: round2(price * cfg.commissionRate) };
    unit.buyer = round2(unit.farmer + unit.transport + unit.commission);
    const total = round2(qty * unit.buyer);
    const orderId = this.insert('INSERT INTO orders(buyer_id, kind, need_date, created_on, paid_total) VALUES (?, \'haggle\', ?, ?, ?)',
      h.buyer_id, h.need_date, this.today(), total);
    const lineId = this.insertLine(orderId, l.crop_id, l.grade, h.qty_kg, qty, h.p_ref, unit);
    this.createAssignment({ lineId, supplierId: l.supplier_id, listingId: l.id, qty, farmerPrice: price, dueDate: h.need_date });
    this.takePayment(h.buyer_id, orderId, total);
    this.run("UPDATE haggles SET status = 'agreed', agreed_price = ?, order_id = ? WHERE id = ?", price, orderId, id);
    this.notify(h.buyer_id, `Haggle #${id} agreed at ₱${price}/kg. Order #${orderId} placed (₱${total.toLocaleString()}).`);
    this.notify(h.supplier_id, `Haggle #${id} agreed at ₱${price}/kg for ${qty} kg.`);
    return this.haggle(id);
  }

  // ---------------------------------------------------------------- admin metrics
  metrics() {
    const cfg = this.config();
    const sum = (kind) => this.one('SELECT COALESCE(SUM(amount),0) AS s FROM transfers WHERE kind = ?', kind).s;
    const finals = this.all(`SELECT status, due_date AS dueDate, delivered_on AS deliveredOn FROM assignments WHERE status IN (${inList(FINAL_STATUSES)})`);
    const onTime = finals.filter((a) => a.status === 'confirmed' && a.deliveredOn <= a.dueDate).length;
    const buyerCounts = this.all('SELECT buyer_id, COUNT(*) AS n FROM orders GROUP BY buyer_id');
    const repeat = buyerCounts.filter((b) => b.n >= 2).length;
    const orders = this.one('SELECT COUNT(*) AS n FROM orders').n;
    const gmv = round2(sum('buyer_payment') + sum('credit_applied') - sum('refund'));
    const commission = round2(sum('commission') + sum('price_gap_surplus'));
    const contribution = round2(commission - sum('payment_fee') - sum('reserve_contribution'));
    const onTimeRate = finals.length ? onTime / finals.length : null;
    const repeatRate = buyerCounts.length ? repeat / buyerCounts.length : null;
    return {
      today: this.today(),
      orders,
      gmv,
      avgOrderValue: orders ? round2(gmv / orders) : 0,
      commission,
      contribution,
      reserveBalance: this.balance('reserve'),
      escrowBalance: this.balance('escrow'),
      farmerPayouts: round2(sum('payout')),
      penaltyCredits: round2(sum('penalty_credit')),
      priceGapsCovered: round2(sum('price_gap')),
      finishedAssignments: finals.length,
      onTimeRate,
      repeatBuyerRate: repeatRate,
      openAssignments: this.one(`SELECT COUNT(*) AS n FROM assignments WHERE status IN (${inList(OPEN_STATUSES)}, 'delivered')`).n,
      lateAssignments: this.one(`SELECT COUNT(*) AS n FROM assignments WHERE status IN (${inList(OPEN_STATUSES)}) AND days_late > 0`).n,
      noTransport: this.one(`SELECT COUNT(*) AS n FROM assignments WHERE status IN (${inList(OPEN_STATUSES)}) AND trip_id IS NULL`).n,
      suppliers: this.one("SELECT COUNT(*) AS n FROM users WHERE role = 'supplier'").n,
      buyers: this.one("SELECT COUNT(*) AS n FROM users WHERE role = 'buyer'").n,
      goNoGo: {
        onTime: { target: 0.9, value: onTimeRate, pass: onTimeRate != null && onTimeRate >= 0.9 },
        repeatBuyers: { target: 0.6, value: repeatRate, pass: repeatRate != null && repeatRate >= 0.6 },
      },
      release2: cfg.release2,
    };
  }

  supplierSummary(supplierId) {
    const rating = this.supplierRating(supplierId);
    const earned = this.one("SELECT COALESCE(SUM(amount),0) AS s FROM transfers WHERE to_acct = ? AND kind = 'farmer_earning'", `farmer:${supplierId}`).s;
    const kg = this.one("SELECT COALESCE(SUM(accepted_kg),0) AS kg FROM assignments WHERE supplier_id = ? AND status = 'confirmed'", supplierId).kg;
    return { rating, earned: round2(earned), pendingPayout: this.balance(`farmer:${supplierId}`), kgSold: kg, avgNetPerKg: kg ? round2(earned / kg) : null };
  }
}
