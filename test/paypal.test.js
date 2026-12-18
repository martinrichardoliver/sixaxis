import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPayPal, paypalConfigFromEnv } from '../src/payments/paypal.js';
import { createApp } from '../src/server.js';

test('config comes from Paypal_Client_ID and PaypalSecretKey; sandbox by default', () => {
  assert.equal(paypalConfigFromEnv({}), null);
  assert.equal(paypalConfigFromEnv({ Paypal_Client_ID: 'id' }), null);
  assert.deepEqual(paypalConfigFromEnv({ Paypal_Client_ID: 'id', PaypalSecretKey: 's' }), { clientId: 'id', secret: 's', mode: 'sandbox', currency: 'PHP', webhookId: null });
  assert.equal(paypalConfigFromEnv({ Paypal_Client_ID: 'id', PaypalSecretKey: 's', PAYPAL_WEBHOOK_ID: 'WH' }).webhookId, 'WH');
  assert.equal(paypalConfigFromEnv({ Paypal_Client_ID: 'id', PaypalSecretKey: 's', PAYPAL_ENV: 'live' }).mode, 'live');
});

/** Fake PayPal REST API recording every call. */
function fakeFetch() {
  const calls = [];
  const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const impl = async (url, opts) => {
    calls.push({ url, ...opts });
    const path = new URL(url).pathname;
    if (path === '/v1/oauth2/token') return json(200, { access_token: 'tok', expires_in: 3600 });
    if (path === '/v2/checkout/orders') return json(201, { id: 'PP-1', status: 'CREATED' });
    if (path === '/v2/checkout/orders/PP-1/capture') {
      return json(201, { status: 'COMPLETED', payer: { email_address: 'buyer@example.com' }, purchase_units: [{ payments: { captures: [{ id: 'CAP-1', status: 'COMPLETED', amount: { currency_code: 'PHP', value: '123.45' } }] } }] });
    }
    if (path === '/v2/checkout/orders/BAD/capture') return json(422, { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'INSTRUMENT_DECLINED' }] });
    return json(404, { name: 'RESOURCE_NOT_FOUND' });
  };
  return { impl, calls };
}

test('PayPal client: token reuse, order body, capture parsing, errors', async () => {
  const f = fakeFetch();
  const pp = createPayPal({ clientId: 'cid', secret: 'sec' }, { fetchImpl: f.impl });
  const o = await pp.createOrder({ amount: 123.4, referenceId: 'intent-1', description: 'x' });
  assert.equal(o.id, 'PP-1');
  const create = f.calls.find((c) => c.url.endsWith('/v2/checkout/orders'));
  assert.ok(create.url.startsWith('https://api-m.sandbox.paypal.com'));
  const body = JSON.parse(create.body);
  assert.equal(body.intent, 'CAPTURE');
  assert.deepEqual(body.purchase_units[0].amount, { currency_code: 'PHP', value: '123.40' });
  assert.equal(create.headers.Authorization, 'Bearer tok');
  const tokenCall = f.calls[0];
  assert.equal(tokenCall.headers.Authorization, `Basic ${Buffer.from('cid:sec').toString('base64')}`);

  const c = await pp.captureOrder('PP-1');
  assert.deepEqual({ ...c, payerEmail: undefined }, { status: 'COMPLETED', captureId: 'CAP-1', captureStatus: 'COMPLETED', amount: 123.45, currency: 'PHP', payerEmail: undefined });
  assert.equal(f.calls.filter((x) => x.url.endsWith('/v1/oauth2/token')).length, 1, 'token cached');
  await assert.rejects(pp.captureOrder('BAD'), /INSTRUMENT_DECLINED/);
});

/** In-memory stand-in for the PayPal client used by the server. */
function fakePayPal({ captureAmount } = {}) {
  const orders = new Map();
  const refunds = [];
  let n = 0;
  return {
    refunds,
    mode: 'sandbox', currency: 'PHP', clientId: 'public-client-id',
    async createOrder({ amount }) { const id = `PP-${++n}`; orders.set(id, amount); return { id, status: 'CREATED' }; },
    async captureOrder(id) {
      return { status: 'COMPLETED', captureId: `CAP-${id}`, captureStatus: 'COMPLETED', amount: captureAmount ?? orders.get(id), currency: 'PHP' };
    },
    async refundCapture(captureId) { refunds.push(captureId); return { id: `R-${captureId}`, status: 'COMPLETED' }; },
  };
}

async function withServer(paypal, fn) {
  const app = createApp({ paypal, google: false });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (path, body) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  try { await fn({ base, post, platform: app.platform }); } finally { app.server.close(); }
}

test('checkout: PayPal create -> capture places the order and books ext:paypal into escrow', async () => {
  const pp = fakePayPal();
  await withServer(pp, async ({ base, post, platform }) => {
    const cfg = await (await fetch(`${base}/api/payments/config`)).json();
    assert.deepEqual(cfg.paypal, { enabled: true, clientId: 'public-client-id', currency: 'PHP', mode: 'sandbox' });
    assert.equal(JSON.stringify(cfg).includes('secret'), false);

    const buyer = platform.users('buyer')[0];
    const crop = platform.cropByName('Cabbage');
    const cart = { buyerId: buyer.id, kind: 'ondemand', lines: [{ cropId: crop.id, grade: 'A', qtyKg: 100 }] };

    // Simulated path is closed while PayPal is on.
    assert.equal((await post('/api/orders', cart)).status, 402);

    const created = await post('/api/payments/paypal/orders', cart);
    assert.equal(created.status, 200);
    const cap = await post(`/api/payments/paypal/orders/${created.data.id}/capture`, {});
    assert.equal(cap.status, 200);
    assert.equal(cap.data.payment_method, 'paypal');
    assert.equal(cap.data.payment_ref, `CAP-${created.data.id}`);
    assert.equal(platform.balance('ext:paypal'), -created.data.amount);
    assert.equal(platform.balance('escrow'), cap.data.paid_total);

    // A second capture call (double click) returns the same order, no second order.
    const again = await post(`/api/payments/paypal/orders/${created.data.id}/capture`, {});
    assert.equal(again.data.id, cap.data.id);
    assert.equal(platform.orders().length, 1);
  });
});

test('checkout: amount mismatch after capture is refunded and no order is created', async () => {
  const pp = fakePayPal({ captureAmount: 1 });
  await withServer(pp, async ({ post, platform }) => {
    const buyer = platform.users('buyer')[0];
    const crop = platform.cropByName('Cabbage');
    const created = await post('/api/payments/paypal/orders', { buyerId: buyer.id, kind: 'ondemand', lines: [{ cropId: crop.id, grade: 'A', qtyKg: 100 }] });
    const cap = await post(`/api/payments/paypal/orders/${created.data.id}/capture`, {});
    assert.equal(cap.status, 409);
    assert.match(cap.data.error, /refunded/);
    assert.deepEqual(pp.refunds, [`CAP-${created.data.id}`]);
    assert.equal(platform.orders().length, 0);
    assert.equal(platform.one('SELECT status FROM payment_intents').status, 'refunded');
  });
});

// ---------------------------------------------------------------- webhooks
import { describeEvent } from '../src/payments/paypal.js';

const captureEvent = (id, { captureId = 'CAP-X', orderId = 'PP-1', value = '100.00', type = 'PAYMENT.CAPTURE.COMPLETED' } = {}) => ({
  id, event_type: type, resource_type: 'capture', summary: `Payment ${type}`,
  resource: { id: captureId, status: 'COMPLETED', amount: { currency_code: 'PHP', value }, supplementary_data: { related_ids: { order_id: orderId } } },
});

test('describeEvent pulls amount, capture id and PayPal order id', () => {
  assert.deepEqual(describeEvent(captureEvent('WH-1')), {
    eventType: 'PAYMENT.CAPTURE.COMPLETED', resourceId: 'CAP-X', paypalOrderId: 'PP-1', amount: 100, currency: 'PHP', summary: 'Payment PAYMENT.CAPTURE.COMPLETED',
  });
});

test('verifyWebhookSignature sends the raw event unchanged and needs all headers', async () => {
  const sent = [];
  const fetchImpl = async (url, opts) => {
    sent.push({ url, ...opts });
    const body = url.endsWith('/token') ? { access_token: 't', expires_in: 3600 } : { verification_status: 'SUCCESS' };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const pp = createPayPal({ clientId: 'c', secret: 's' }, { fetchImpl });
  const raw = '{"id":"WH-1","amount":1.10}'; // 1.10 would become 1.1 if re-serialised
  const headers = { 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.sandbox.paypal.com/cert', 'paypal-transmission-id': 'T', 'paypal-transmission-sig': 'S', 'paypal-transmission-time': '2026-12-18T00:00:00Z' };
  assert.equal(await pp.verifyWebhookSignature({ headers, rawBody: raw, webhookId: 'WH' }), true);
  const call = sent.find((c) => c.url.endsWith('/verify-webhook-signature'));
  assert.ok(call.body.endsWith(`"webhook_event":${raw}}`));
  assert.equal(JSON.parse(call.body).webhook_id, 'WH');
  assert.equal(await pp.verifyWebhookSignature({ headers: {}, rawBody: raw, webhookId: 'WH' }), false);
});

function fakePayPalWithHooks({ valid = true, events = [] } = {}) {
  return { ...fakePayPal(), webhookId: 'WH-ID', async verifyWebhookSignature() { return valid; }, async listWebhookEvents() { return events; } };
}

const adminNotes = (platform) => platform.notifications(platform.users('admin')[0].id);

test('webhook: rejects bad signatures, stores each event once and notifies admins', async () => {
  await withServer(fakePayPalWithHooks({ valid: false }), async ({ post }) => {
    assert.equal((await post('/api/webhooks/paypal', captureEvent('WH-1'))).status, 400);
  });
  await withServer(fakePayPalWithHooks(), async ({ post, platform }) => {
    const evt = captureEvent('WH-2', { type: 'PAYMENT.CAPTURE.REFUNDED', captureId: 'REF-1', value: '250.00' });
    assert.deepEqual((await post('/api/webhooks/paypal', evt)).data, { ok: true, stored: true });
    assert.deepEqual((await post('/api/webhooks/paypal', evt)).data, { ok: true, stored: false }); // PayPal retry
    assert.equal(platform.paymentEvents().length, 1);
    assert.match(adminNotes(platform)[0].text, /PAYMENT.CAPTURE.REFUNDED PHP 250.00/);
  });
  await withServer(fakePayPal(), async ({ post }) => {
    assert.equal((await post('/api/webhooks/paypal', captureEvent('WH-3'))).status, 503); // no PAYPAL_WEBHOOK_ID
  });
});

test('sales feed: checkout sale notifies once; PayPal copy of the same capture is quiet', async () => {
  await withServer(fakePayPalWithHooks(), async ({ post, platform }) => {
    const buyer = platform.users('buyer')[0];
    const crop = platform.cropByName('Cabbage');
    const created = await post('/api/payments/paypal/orders', { buyerId: buyer.id, kind: 'ondemand', lines: [{ cropId: crop.id, grade: 'A', qtyKg: 50 }] });
    const order = (await post(`/api/payments/paypal/orders/${created.data.id}/capture`, {})).data;
    const sale = platform.paymentEvents()[0];
    assert.equal(sale.event_type, 'SALE');
    assert.equal(sale.order_id, order.id);
    assert.equal(sale.buyer, buyer.name);
    const before = adminNotes(platform).length;
    await post('/api/webhooks/paypal', captureEvent('WH-9', { captureId: `CAP-${created.data.id}`, orderId: created.data.id, value: String(created.data.amount) }));
    assert.equal(platform.paymentEvents().length, 2);
    assert.equal(adminNotes(platform).length, before, 'no second notification for the same sale');
  });
});

test('webhook completes a checkout whose browser never called capture', async () => {
  await withServer(fakePayPalWithHooks(), async ({ post, platform }) => {
    const buyer = platform.users('buyer')[0];
    const crop = platform.cropByName('Cabbage');
    const created = await post('/api/payments/paypal/orders', { buyerId: buyer.id, kind: 'ondemand', lines: [{ cropId: crop.id, grade: 'A', qtyKg: 50 }] });
    await post('/api/webhooks/paypal', captureEvent('WH-5', { captureId: 'CAP-LATE', orderId: created.data.id, value: created.data.amount.toFixed(2) }));
    const orders = platform.orders();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].payment_ref, 'CAP-LATE');
    assert.equal(platform.one('SELECT status FROM payment_intents').status, 'paid');
  });
});

test('fetch events from PayPal stores new ones (local mode, no public URL)', async () => {
  await withServer(fakePayPalWithHooks({ events: [captureEvent('WH-7', { type: 'CUSTOMER.DISPUTE.CREATED' }), captureEvent('WH-8', { type: 'PAYMENT.CAPTURE.DENIED' })] }), async ({ post, platform }) => {
    assert.deepEqual((await post('/api/admin/paypal/fetch-events', {})).data, { fetched: 2, added: 2 });
    assert.deepEqual((await post('/api/admin/paypal/fetch-events', {})).data, { fetched: 2, added: 0 });
    assert.equal(platform.paymentEvents().every((e) => e.source === 'fetch'), true);
  });
});
