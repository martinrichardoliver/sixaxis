// HTTP API + static web apps. No external dependencies.
//   node src/server.js [--reset] [--port 3000] [--db data/farm.db]

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { Platform, AppError } from './platform.js';
import { seed } from './seed.js';
import { handleSms } from './sms.js';
import { paypalConfigFromEnv, createPayPal, PayPalError, describeEvent } from './payments/paypal.js';
import { googleConfigFromEnv, createGoogleAuth, AuthError, randomToken, sha256 } from './auth/google.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
// Changes on every start, so pages ask for fresh app.js / styles.css after a deploy.
const BUILD = Date.now().toString(36);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };

/**
 * @param opts.paypal  undefined = read Paypal_Client_ID / PaypalSecretKey from the environment,
 *                     false = simulated payments only, or a client object (tests inject a mock)
 * @param opts.google  undefined = read Google_Client_ID / Google_Client_secret from the environment,
 *                     false = no sign-in (demo mode: anyone can act as anyone), or an auth object (tests)
 */
export function createApp({ dbFile = ':memory:', uploadsDir = null, reset = false, paypal: paypalOpt, google: googleOpt } = {}) {
  let paypal = null;
  if (paypalOpt === undefined) {
    const cfg = paypalConfigFromEnv();
    paypal = cfg ? createPayPal(cfg) : null;
  } else if (paypalOpt) {
    paypal = paypalOpt;
  }
  let google = null;
  if (googleOpt === undefined) {
    const cfg = googleConfigFromEnv();
    google = cfg ? createGoogleAuth(cfg) : null;
  } else if (googleOpt) {
    google = googleOpt;
  }
  const authOn = !!google;
  const secureCookies = authOn && google.appUrl.startsWith('https://');
  const pendingLogins = new Map(); // state -> { verifier, nonce, expires }
  if (reset && dbFile !== ':memory:') for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
  if (dbFile !== ':memory:') fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = openDb(dbFile);
  let platform = new Platform(db);
  if (!platform.users().length) seed(platform);
  if (uploadsDir) fs.mkdirSync(uploadsDir, { recursive: true });

  const id = (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new AppError('Invalid id');
    return n;
  };

  function savePhoto(dataUrl) {
    if (!dataUrl) return null;
    if (!uploadsDir) return 'photo-not-stored';
    const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) throw new AppError('Photo must be a JPEG or PNG');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 3 * 1024 * 1024) throw new AppError('Photo too large (max 3 MB)');
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${m[1] === 'jpeg' ? 'jpg' : 'png'}`;
    fs.writeFileSync(path.join(uploadsDir, name), buf);
    return `/uploads/${name}`;
  }

  /** Captured PayPal money -> order, or automatic refund if the order can't be placed. */
  async function finishCapture(intent, cap) {
    try {
      return platform.completeCheckout(intent.id, { amount: cap.amount, captureId: cap.captureId });
    } catch (e) {
      let refunded = false;
      try { await paypal.refundCapture(cap.captureId); refunded = true; } catch (re) { console.error('PayPal refund failed', cap.captureId, re.message); }
      platform.failIntent(intent.id, refunded ? 'refunded' : 'failed', e.message, cap.captureId);
      platform.notifyAdmins(`PayPal capture ${cap.captureId} could not become an order (${e.message}); ${refunded ? 'refunded' : 'REFUND FAILED, refund it by hand'}.`);
      throw new AppError(`${e.message}. ${refunded ? 'Your PayPal payment was refunded.' : 'Refund failed: contact support with capture ' + cap.captureId}`, 409);
    }
  }

  /** Stores a PayPal event in the sales feed; completes a checkout the browser never finished. */
  async function handlePayPalEvent(evt, source) {
    if (!evt?.id || !evt.event_type) throw new AppError('Not a PayPal event');
    const d = describeEvent(evt);
    const intent = d.paypalOrderId ? platform.one('SELECT * FROM payment_intents WHERE provider_order_id = ?', d.paypalOrderId) : null;
    let orderId = intent?.order_id ?? null;

    // Buyer paid but closed the page before our capture call returned: finish it here.
    if (d.eventType === 'PAYMENT.CAPTURE.COMPLETED' && intent && ['created', 'capturing'].includes(intent.status)) {
      try {
        orderId = (await finishCapture(intent, { amount: d.amount, captureId: d.resourceId })).id;
      } catch { /* refund handled and admins told in finishCapture */ }
    }
    // Our checkout already announced this sale: store PayPal's copy quietly.
    const alreadyAnnounced = d.eventType === 'PAYMENT.CAPTURE.COMPLETED'
      && !!platform.one('SELECT 1 FROM payment_events WHERE id = ?', `checkout:${d.resourceId}`);
    const stored = platform.recordPaymentEvent({
      id: evt.id, source, eventType: d.eventType, resourceId: d.resourceId, providerOrderId: d.paypalOrderId,
      amount: d.amount, currency: d.currency, orderId, summary: d.summary, payload: evt, notify: !alreadyAnnounced,
    });
    return { ok: true, stored };
  }

  // ---------------------------------------------------------------- access control
  // With Google sign-in on, every /api route needs a signed-in user unless marked OPEN,
  // ADMIN routes need the admin role, and a non-admin can only act as themself.
  // With sign-in off (no Google credentials), everything is open, as in the original demo.
  const OPEN = 'public';
  const ADMIN = 'admin';

  /** Throws unless the signed-in user is this user (admins may act for anyone). */
  function self(ctx, userId) {
    if (ctx.admin) return;
    if (userId == null || ctx.user.id !== Number(userId)) throw new AppError('You can only do this for your own account', 403);
  }
  /** Throws unless the caller is an admin. */
  function adminOnly(ctx) {
    if (!ctx.admin) throw new AppError('Admins only', 403);
  }

  // [method, pattern, handler(params, body, query, rawBody, headers, ctx), access]
  const routes = [
    // Sign-in state and onboarding of new Google users
    ['GET', '/api/me', (_, __, ___, ____, _____, ctx) => {
      if (!authOn) return { authEnabled: false };
      const s = ctx.session;
      return {
        authEnabled: true,
        user: s?.user ?? null,
        profile: s ? { email: s.email, name: s.name, picture: s.picture } : null,
        canBeAdmin: s ? canBeAdmin(s.email) : false,
      };
    }, OPEN],
    ['POST', '/api/me/onboard', (_, b, __, ___, ____, ctx) => {
      if (!authOn) throw new AppError('Sign-in is not enabled', 404);
      if (!ctx.session) throw new AppError('Sign in with Google first', 401);
      return platform.onboard(ctx.session.token_hash, {
        role: b.role, name: String(b.name || '').trim() || null, businessType: b.businessType || null,
        ...(LOCATIONS[b.location] || LOCATIONS['Metro Manila']), phone: String(b.phone || '').trim() || null,
      }, { allowAdmin: canBeAdmin(ctx.session.email) });
    }, OPEN],

    ['GET', '/api/health', () => ({ ok: true }), OPEN],
    ['GET', '/api/state', () => ({ today: platform.today(), config: platform.config(), authEnabled: authOn }), OPEN],
    ['GET', '/api/users', (_, __, q) => platform.users(q.get('role')), ADMIN],
    ['POST', '/api/users', (_, b) => platform.createUser(b), ADMIN],
    ['GET', '/api/crops', () => platform.crops(), OPEN],
    ['GET', '/api/prices', (_, __, q) => platform.priceBoard(q.get('date') || undefined), OPEN],
    ['GET', '/api/prices/:crop/:grade/history', (p) => platform.priceHistory(id(p.crop), p.grade), OPEN],
    ['GET', '/api/notifications/:user', (p) => platform.notifications(id(p.user))],
    ['GET', '/api/wallet/:user', (p) => ({ balance: platform.balance(`buyer:${id(p.user)}`) })],

    // Supplier app
    ['GET', '/api/listings', (_, __, q) => platform.listings({ supplierId: q.get('supplierId') ? id(q.get('supplierId')) : null, activeOnly: q.get('all') !== '1' })],
    ['POST', '/api/listings', (_, b) => platform.createListing(id(b.supplierId), { ...b, cropId: id(b.cropId), qtyKg: Number(b.qtyKg), askPrice: Number(b.askPrice) })],
    ['DELETE', '/api/listings/:id', (p, b) => platform.withdrawListing(id(p.id), id(b.supplierId))],
    ['GET', '/api/suppliers/:id/summary', (p, _, __, ___, ____, ctx) => { self(ctx, id(p.id)); return platform.supplierSummary(id(p.id)); }],
    ['POST', '/api/assignments/:id/delay', (p, b) => platform.reportDelay(id(p.id), id(b.supplierId), Number(b.days))],

    // Buyer app
    ['POST', '/api/orders/quote', (_, b) => platform.quote(id(b.buyerId), b)],
    ['POST', '/api/orders', (_, b) => {
      // With PayPal on, anything not covered by wallet credit must go through PayPal checkout.
      if (paypal && platform.quote(id(b.buyerId), b).toPay > 0) throw new AppError('Pay for this order with PayPal', 402);
      return platform.createOrder(id(b.buyerId), b);
    }],

    // Payments: PayPal sandbox checkout (Orders v2). The secret never leaves the server.
    ['GET', '/api/payments/config', () => ({
      paypal: paypal ? { enabled: true, clientId: paypal.clientId, currency: paypal.currency, mode: paypal.mode } : { enabled: false },
    }), OPEN],
    ['POST', '/api/payments/paypal/orders', async (_, b) => {
      if (!paypal) throw new AppError('PayPal is not configured', 404);
      const intent = platform.startCheckout(id(b.buyerId), b, 'paypal');
      try {
        const pp = await paypal.createOrder({ amount: intent.amount, referenceId: `intent-${intent.intentId}`, description: `Farm-to-Market order, delivery ${intent.quote.needDate}` });
        platform.setIntentProviderOrder(intent.intentId, pp.id);
        return { id: pp.id, amount: intent.amount };
      } catch (e) {
        platform.failIntent(intent.intentId, 'failed', e.message);
        throw e;
      }
    }],
    ['POST', '/api/payments/paypal/orders/:ppid/capture', async (p, _, __, ___, ____, ctx) => {
      if (!paypal) throw new AppError('PayPal is not configured', 404);
      const intent = platform.intentByProviderOrder(p.ppid);
      self(ctx, intent.buyer_id);
      if (intent.status === 'paid') return platform.order(intent.order_id); // repeat click
      if (!platform.claimIntent(intent.id, 'created', 'capturing')) throw new AppError(`Payment is ${intent.status}`, 409);

      let cap;
      try {
        cap = await paypal.captureOrder(p.ppid, `capture-intent-${intent.id}`);
      } catch (e) {
        platform.failIntent(intent.id, 'failed', e.message);
        throw e;
      }
      if (cap.status !== 'COMPLETED' || cap.captureStatus !== 'COMPLETED' || cap.currency !== paypal.currency) {
        platform.failIntent(intent.id, 'failed', `Capture ${cap.status}/${cap.captureStatus}`, cap.captureId);
        throw new AppError(`PayPal payment not completed (${cap.captureStatus || cap.status})`, 402);
      }
      return finishCapture(intent, cap);
    }],

    // PayPal webhooks: PayPal POSTs here once the site has a public HTTPS URL.
    ['POST', '/api/webhooks/paypal', async (_, body, __, raw, headers) => {
      if (!paypal) throw new AppError('PayPal is not configured', 404);
      if (!paypal.webhookId) throw new AppError('Set PAYPAL_WEBHOOK_ID to accept webhooks', 503);
      const ok = await paypal.verifyWebhookSignature({ headers, rawBody: raw, webhookId: paypal.webhookId });
      console.log(`PayPal webhook ${body?.event_type ?? '?'} ${body?.id ?? ''}: signature ${ok ? 'valid' : 'INVALID, rejected'}`);
      if (!ok) throw new AppError('Webhook signature not valid', 400);
      return handlePayPalEvent(body, 'webhook');
    }, OPEN], // authenticated by PayPal's signature, not a session

    // Admin sales feed
    ['GET', '/api/admin/payment-events', () => ({
      events: platform.paymentEvents(),
      paypal: paypal ? { enabled: true, mode: paypal.mode, webhookConfigured: !!paypal.webhookId } : { enabled: false },
    }), ADMIN],
    // Pull events from PayPal instead of waiting for webhooks (works without a public URL).
    ['POST', '/api/admin/paypal/fetch-events', async () => {
      if (!paypal) throw new AppError('PayPal is not configured', 404);
      const since = new Date(Date.now() - 3 * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z'); // PayPal rejects milliseconds
      const events = await paypal.listWebhookEvents({ startTime: since });
      let added = 0;
      for (const evt of events) if ((await handlePayPalEvent(evt, 'fetch')).stored) added++;
      return { fetched: events.length, added };
    }, ADMIN],
    ['GET', '/api/orders', (_, __, q, ___, ____, ctx) => {
      if (!q.get('buyerId')) adminOnly(ctx);
      return platform.orders({ buyerId: q.get('buyerId') ? id(q.get('buyerId')) : null });
    }],
    ['GET', '/api/orders/:id', (p, _, __, ___, ____, ctx) => { const o = platform.order(id(p.id)); self(ctx, o.buyer_id); return o; }],
    ['POST', '/api/assignments/:id/confirm', (p, b, _, __, ___, ctx) => {
      self(ctx, platform.assignment(id(p.id)).buyer_id);
      return platform.confirm(id(p.id), { acceptedKg: Number(b.acceptedKg) });
    }],
    ['POST', '/api/assignments/:id/decision', (p, b) => platform.lateDecision(id(p.id), id(b.buyerId), b.decision)],

    // Assignments (supplier / driver / admin views)
    ['GET', '/api/assignments', (_, __, q, ___, ____, ctx) => {
      if (!q.get('supplierId') && !q.get('driverId') && !q.get('buyerId')) adminOnly(ctx);
      return platform.assignments({
        supplierId: q.get('supplierId') ? id(q.get('supplierId')) : null,
        driverId: q.get('driverId') ? id(q.get('driverId')) : null,
        buyerId: q.get('buyerId') ? id(q.get('buyerId')) : null,
      });
    }],
    ['POST', '/api/assignments/:id/pickup', (p, b, _, __, ___, ctx) => {
      self(ctx, platform.assignment(id(p.id)).driver_id); // the driver on this trip
      return platform.pickup(id(p.id), { pickedKg: Number(b.pickedKg), photo: savePhoto(b.photo) });
    }],
    ['POST', '/api/assignments/:id/deliver', (p, b, _, __, ___, ctx) => {
      self(ctx, platform.assignment(id(p.id)).driver_id);
      return platform.deliver(id(p.id), { deliveredKg: Number(b.deliveredKg), photo: savePhoto(b.photo) });
    }],
    ['POST', '/api/assignments/:id/trip', (p, b) => platform.setTrip(id(p.id), id(b.tripId)), ADMIN],

    // Driver app
    ['GET', '/api/trips', (_, __, q, ___, ____, ctx) => {
      if (!q.get('driverId')) adminOnly(ctx);
      return platform.trips({ driverId: q.get('driverId') ? id(q.get('driverId')) : null, from: q.get('from') });
    }],
    ['POST', '/api/trips', (_, b) => platform.createPasabuyTrip(id(b.driverId), { ...b, capacityKg: Number(b.capacityKg) })],

    // Haggle (Release 2)
    ['GET', '/api/haggles', (_, __, q) => platform.haggles(id(q.get('userId')))],
    ['POST', '/api/haggles', (_, b) => platform.startHaggle(id(b.buyerId), { ...b, listingId: id(b.listingId), qtyKg: Number(b.qtyKg) })],
    ['POST', '/api/haggles/:id/offer', (p, b) => platform.haggleOffer(id(p.id), id(b.userId), Number(b.price))],
    ['POST', '/api/haggles/:id/accept', (p, b) => platform.haggleAccept(id(p.id), id(b.userId))],
    ['POST', '/api/haggles/:id/halfway', (p, b) => platform.haggleHalfway(id(p.id), id(b.userId))],
    ['POST', '/api/haggles/:id/cancel', (p, b) => platform.haggleCancel(id(p.id), id(b.userId))],

    // Admin console
    ['GET', '/api/admin/metrics', () => platform.metrics(), ADMIN],
    ['GET', '/api/admin/ledger', (_, __, q) => platform.ledger({ account: q.get('account') }), ADMIN],
    ['GET', '/api/admin/suppliers', () => platform.users('supplier').map((u) => ({ ...u, ...platform.supplierSummary(u.id) })), ADMIN],
    ['POST', '/api/admin/advance-day', () => platform.advanceDay(), ADMIN],
    ['POST', '/api/admin/run-pricing', () => platform.computeReferencePrices(), ADMIN],
    ['POST', '/api/admin/run-late-check', () => platform.runLateCheck(), ADMIN],
    ['POST', '/api/admin/market-price', (_, b) => {
      platform.setMarketPrice(id(b.cropId), b.grade, platform.today(), Number(b.price), 'admin');
      return platform.computeReferencePrices();
    }, ADMIN],
    ['POST', '/api/admin/settings', (_, b) => platform.updateConfig(b), ADMIN],
    ['POST', '/api/admin/reset', () => {
      // Wipe and reseed (demo only). Signs everyone out: their accounts are deleted too.
      for (const t of ['auth_sessions', 'notifications', 'haggle_offers', 'haggles', 'transfers', 'payment_events', 'payment_intents', 'assignments', 'trips', 'order_lines', 'orders',
        'listings', 'reference_prices', 'market_prices', 'crops', 'users', 'settings']) db.exec(`DELETE FROM ${t}`);
      platform = new Platform(db);
      return seed(platform);
    }, ADMIN],
    ['POST', '/api/sms', (_, b) => ({ reply: handleSms(platform, b.from, b.text) }), ADMIN], // simulator in the admin console
  ].map(([method, pattern, handler, access = 'user']) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    return { method, re, keys, handler, access };
  });

  // ---------------------------------------------------------------- Google sign-in
  const LOCATIONS = {
    'Metro Manila': { area: 'Metro Manila', lat: 14.6091, lng: 121.0223 },
    Benguet: { area: 'Benguet', lat: 16.4550, lng: 120.5880 },
    'Nueva Ecija': { area: 'Nueva Ecija', lat: 15.5784, lng: 121.0687 },
    Pampanga: { area: 'Pampanga', lat: 15.0794, lng: 120.6200 },
    Bulacan: { area: 'Bulacan', lat: 14.7943, lng: 120.8799 },
  };

  /** Admin role: emails in ADMIN_EMAILS; if that is empty, the first Google account to set up (bootstrap). */
  function canBeAdmin(email) {
    if (google.adminEmails.length) return google.adminEmails.includes(String(email).toLowerCase());
    return platform.googleAdminCount() === 0;
  }

  const SESSION_COOKIE = 'ftm_session';
  const STATE_COOKIE = 'ftm_oauth';
  function parseCookies(header = '') {
    return Object.fromEntries(header.split(';').map((c) => c.trim()).filter(Boolean).map((c) => {
      const i = c.indexOf('=');
      return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))];
    }));
  }
  const cookie = (name, value, maxAgeSec) =>
    `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureCookies ? '; Secure' : ''}`;
  const redirect = (res, location, cookies = []) => {
    res.writeHead(302, { Location: location, 'Set-Cookie': cookies, 'Cache-Control': 'no-store' }).end();
  };

  function currentSession(req) {
    if (!authOn) return null;
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return null;
    const s = platform.session(sha256(token));
    return s ? { ...s, token_hash: sha256(token) } : null;
  }

  async function handleAuth(req, res, url) {
    if (!authOn) return redirect(res, '/');
    const fail = (msg) => redirect(res, `/?auth_error=${encodeURIComponent(msg)}`, [cookie(STATE_COOKIE, '', 0)]);

    if (req.method === 'GET' && url.pathname === '/auth/google') {
      const { url: googleUrl, state, verifier, nonce } = google.begin();
      const now = Date.now();
      for (const [k, v] of pendingLogins) if (v.expires < now) pendingLogins.delete(k);
      pendingLogins.set(state, { verifier, nonce, expires: now + 10 * 60000 });
      return redirect(res, googleUrl, [cookie(STATE_COOKIE, state, 600)]);
    }

    if (req.method === 'GET' && url.pathname === google.callbackPath) {
      if (url.searchParams.get('error')) return fail(`Google sign-in was cancelled (${url.searchParams.get('error')})`);
      const state = url.searchParams.get('state');
      const pending = state && pendingLogins.get(state);
      // The state must match the cookie set in this browser (stops login CSRF) and be unused.
      if (!pending || parseCookies(req.headers.cookie)[STATE_COOKIE] !== state || pending.expires < Date.now()) {
        return fail('Sign-in expired or was started in another browser. Please try again.');
      }
      pendingLogins.delete(state);
      try {
        const profile = await google.finish({ code: url.searchParams.get('code'), verifier: pending.verifier, nonce: pending.nonce });
        let user = platform.userForGoogle(profile);
        if (!user && google.adminEmails.includes(profile.email)) {
          user = platform.createUser({ role: 'admin', name: profile.name });
          platform.run('UPDATE users SET email = ?, google_sub = ? WHERE id = ?', profile.email, profile.sub, user.id);
        }
        const token = randomToken();
        platform.createSession(sha256(token), profile, user?.id ?? null);
        return redirect(res, '/', [cookie(SESSION_COOKIE, token, Platform.SESSION_DAYS * 86400), cookie(STATE_COOKIE, '', 0)]);
      } catch (e) {
        if (e instanceof AuthError || e instanceof AppError) return fail(e.message);
        throw e;
      }
    }

    if (req.method === 'POST' && url.pathname === '/auth/logout') {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      if (token) platform.endSession(sha256(token));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': [cookie(SESSION_COOKIE, '', 0)] }).end('{"ok":true}');
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  }

  /** A non-admin may only name their own id in buyerId / supplierId / driverId / userId / :user. */
  function checkActorIds(ctx, params, body, query) {
    if (ctx.admin) return;
    const ids = [params.user];
    for (const k of ['buyerId', 'supplierId', 'driverId', 'userId']) ids.push(body?.[k], query.get(k));
    for (const v of ids) if (v != null && v !== '') self(ctx, v);
  }

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 5 * 1024 * 1024) throw new AppError('Request too large', 413);
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return { body: {}, raw };
    try { return { body: JSON.parse(raw), raw }; } catch { throw new AppError('Invalid JSON'); }
  }

  function serveStatic(res, urlPath) {
    let base = PUBLIC;
    let rel = urlPath === '/' ? '/index.html' : urlPath;
    if (urlPath.startsWith('/uploads/') && uploadsDir) { base = uploadsDir; rel = urlPath.slice('/uploads'.length); }
    const file = path.resolve(base, `.${decodeURIComponent(rel)}`);
    if (!file.startsWith(path.resolve(base) + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    const ext = path.extname(file);
    // Code and pages must always be revalidated (Cloudflare caches .js/.css for hours otherwise);
    // images change rarely and may be cached for a day.
    const cache = ['.html', '.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=86400';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': cache });
    if (ext === '.html') return res.end(fs.readFileSync(file, 'utf8').replaceAll('__V__', BUILD));
    fs.createReadStream(file).pipe(res);
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/auth/') || (authOn && url.pathname === google.callbackPath)) {
      try { return await handleAuth(req, res, url); } catch (e) {
        console.error(e);
        return redirect(res, '/?auth_error=Sign-in%20failed');
      }
    }
    if (!url.pathname.startsWith('/api/')) return serveStatic(res, url.pathname);
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data ?? { ok: true }));
    };
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]]));
        const session = currentSession(req);
        const user = session?.user ?? null;
        const ctx = { authOn, session, user, admin: !authOn || user?.role === 'admin' };
        if (authOn && r.access !== OPEN) {
          if (!user) throw new AppError(session ? 'Finish setting up your account first' : 'Sign in with Google first', 401);
          if (r.access === ADMIN && !ctx.admin) throw new AppError('Admins only', 403);
        }
        const { body, raw } = req.method === 'GET' ? { body: {}, raw: '' } : await readBody(req);
        if (authOn && r.access !== OPEN) checkActorIds(ctx, params, body, url.searchParams);
        return send(200, await r.handler(params, body, url.searchParams, raw, req.headers, ctx));
      }
      send(404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof AppError || e instanceof PayPalError) return send(e.status, { error: e.message });
      console.error(e);
      send(500, { error: 'Internal error' });
    }
  }

  return { server: http.createServer(handle), get platform() { return platform; }, db };
}

/**
 * Safety checks for a public deployment (NODE_ENV=production). Without them anyone could
 * use the open demo mode, or the first stranger to sign in could make themselves admin.
 */
export function productionProblems(env, google) {
  if (env.NODE_ENV !== 'production') return [];
  const out = [];
  if (!google) out.push('Google sign-in is not configured (set Google_Client_ID and Google_Client_secret); the open demo mode is local-only');
  else {
    if (!google.redirectUri.startsWith('https://')) out.push(`Google_Redirect_URL must be https:// (got ${google.redirectUri})`);
    if (!google.adminEmails.length) out.push('ADMIN_EMAILS is empty; set it to the Google email(s) allowed to be admin');
  }
  return out;
}

// CLI entry point
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
  const port = Number(arg('--port', process.env.PORT || 3000));
  // DATA_DIR: where the SQLite file and uploads live (point it at a persistent disk when hosting).
  const dataDir = path.resolve(ROOT, process.env.DATA_DIR || 'data');
  const dbFile = path.resolve(ROOT, arg('--db', path.join(dataDir, 'farm.db')));
  // Optional local .env (KEY=value lines) for Paypal_Client_ID / PaypalSecretKey.
  // Loaded before createApp so payments see it. Variables already set in the environment win.
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
  const pp = paypalConfigFromEnv();
  const g = googleConfigFromEnv(process.env, `http://localhost:${port}`);
  const problems = productionProblems(process.env, g);
  if (problems.length) {
    console.error('Refusing to start in production:\n' + problems.map((p) => `  - ${p}`).join('\n'));
    process.exit(1);
  }
  const { server } = createApp({
    dbFile, uploadsDir: path.join(dataDir, 'uploads'), reset: args.includes('--reset'),
    google: g ? createGoogleAuth(g) : false,
  });
  // HOST=127.0.0.1 keeps the port off the public network (e.g. behind a Cloudflare tunnel).
  const host = process.env.HOST || undefined;
  server.listen(port, host, () => {
    console.log(`Farm-to-Market PoC running at http://${host || 'localhost'}:${port}`);
    console.log(g ? `Sign-in: Google (redirect URI ${g.redirectUri}; admins: ${g.adminEmails.length ? `${g.adminEmails.length} in ADMIN_EMAILS` : 'first Google account to set up'})`
      : 'Sign-in: off (demo mode; set Google_Client_ID and Google_Client_secret to require Google sign-in)');
    console.log(pp ? `Payments: PayPal ${pp.mode} (${pp.currency}); webhooks ${pp.webhookId ? 'on at POST /api/webhooks/paypal' : 'off (no PAYPAL_WEBHOOK_ID)'}` :'Payments: simulated (set Paypal_Client_ID and PaypalSecretKey to enable PayPal sandbox)');
  });
}
