// PayPal Orders v2 client (sandbox by default). No SDK: plain fetch.
//
// Credentials come from environment variables:
//   Paypal_Client_ID   REST app client ID (public; also sent to the browser for the JS SDK)
//   PaypalSecretKey    REST app secret (server only; never logged or returned by the API)
//   PAYPAL_ENV         optional: "sandbox" (default) or "live"
//
// Docs: https://developer.paypal.com/docs/api/orders/v2/

import { randomUUID } from 'node:crypto';

const BASES = { sandbox: 'https://api-m.sandbox.paypal.com', live: 'https://api-m.paypal.com' };

export class PayPalError extends Error {
  constructor(message, status = 502, details = null) { super(message); this.status = status; this.details = details; }
}

/** Reads PayPal settings from the environment; null when not configured. */
/** Sales-related events the platform subscribes to. */
export const WEBHOOK_EVENTS = [
  'CHECKOUT.ORDER.APPROVED',
  'PAYMENT.CAPTURE.COMPLETED',
  'PAYMENT.CAPTURE.PENDING',
  'PAYMENT.CAPTURE.DENIED',
  'PAYMENT.CAPTURE.REFUNDED',
  'PAYMENT.CAPTURE.REVERSED',
  'CUSTOMER.DISPUTE.CREATED',
];

/** One-line description of a PayPal webhook event for the sales feed. */
export function describeEvent(evt) {
  const r = evt.resource || {};
  const amt = r.amount?.value ?? r.purchase_units?.[0]?.amount?.value ?? r.disputed_amount?.value ?? null;
  const cur = r.amount?.currency_code ?? r.purchase_units?.[0]?.amount?.currency_code ?? r.disputed_amount?.currency_code ?? null;
  return {
    eventType: evt.event_type,
    resourceId: r.id ?? null,
    paypalOrderId: r.supplementary_data?.related_ids?.order_id ?? (evt.resource_type === 'checkout-order' ? r.id : null),
    amount: amt == null ? null : Number(amt),
    currency: cur,
    summary: evt.summary || evt.event_type,
  };
}

export function paypalConfigFromEnv(env = process.env) {
  const clientId = env.Paypal_Client_ID;
  const secret = env.PaypalSecretKey;
  if (!clientId || !secret) return null;
  const mode = (env.PAYPAL_ENV || 'sandbox').toLowerCase() === 'live' ? 'live' : 'sandbox';
  return { clientId, secret, mode, currency: 'PHP', webhookId: env.PAYPAL_WEBHOOK_ID || null };
}

export function createPayPal({ clientId, secret, mode = 'sandbox', currency = 'PHP', webhookId = null }, { fetchImpl = fetch } = {}) {
  const base = BASES[mode];
  let token = null; // { value, expiresAt }

  async function call(path, { method = 'GET', body, headers = {}, auth = true } = {}) {
    const h = { ...headers };
    if (auth) h.Authorization = `Bearer ${await accessToken()}`;
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers: h, body });
    } catch (e) {
      throw new PayPalError(`Could not reach PayPal: ${e.message}`);
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (!res.ok) {
      const issue = data.details?.[0]?.issue || data.error || data.name || res.status;
      throw new PayPalError(`PayPal error: ${issue}${data.message ? ` (${data.message})` : ''}`, res.status === 401 ? 502 : 400, data.debug_id);
    }
    return data;
  }

  async function accessToken() {
    if (token && token.expiresAt > Date.now() + 60_000) return token.value;
    const data = await call('/v1/oauth2/token', {
      method: 'POST',
      auth: false,
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    token = { value: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
    return token.value;
  }

  const money = (amount) => ({ currency_code: currency, value: Number(amount).toFixed(2) });

  return {
    mode,
    currency,
    clientId, // public
    webhookId,

    /** Creates a PayPal order the buyer then approves in the PayPal popup. */
    async createOrder({ amount, referenceId, description }) {
      const data = await call('/v2/checkout/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'PayPal-Request-Id': randomUUID() },
        body: JSON.stringify({
          intent: 'CAPTURE',
          purchase_units: [{ reference_id: referenceId, custom_id: referenceId, description: description?.slice(0, 127), amount: money(amount) }],
          application_context: { shipping_preference: 'NO_SHIPPING', user_action: 'PAY_NOW', brand_name: 'Farm-to-Market (sandbox)' },
        }),
      });
      return { id: data.id, status: data.status };
    },

    /** Captures an approved order; returns the capture id and amount actually taken. */
    async captureOrder(orderId, requestId) {
      const data = await call(`/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'PayPal-Request-Id': requestId || randomUUID() },
      });
      const capture = data.purchase_units?.[0]?.payments?.captures?.[0];
      return {
        status: data.status,
        captureId: capture?.id ?? null,
        captureStatus: capture?.status ?? null,
        amount: capture ? Number(capture.amount.value) : null,
        currency: capture?.amount?.currency_code ?? null,
        payerEmail: data.payer?.email_address ?? null,
      };
    },

    // ---- Webhooks -------------------------------------------------------

    /**
     * Asks PayPal whether a received webhook is genuine.
     * The raw request body is passed through unchanged (re-serialising it can break the signature).
     * @returns {Promise<boolean>}
     */
    async verifyWebhookSignature({ headers, rawBody, webhookId }) {
      const h = (k) => headers[k] ?? headers[k.toLowerCase()];
      const fields = {
        auth_algo: h('paypal-auth-algo'),
        cert_url: h('paypal-cert-url'),
        transmission_id: h('paypal-transmission-id'),
        transmission_sig: h('paypal-transmission-sig'),
        transmission_time: h('paypal-transmission-time'),
        webhook_id: webhookId,
      };
      if (Object.values(fields).some((v) => !v)) return false;
      const body = `${JSON.stringify(fields).slice(0, -1)},"webhook_event":${rawBody}}`;
      const data = await call('/v1/notifications/verify-webhook-signature', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
      });
      return data.verification_status === 'SUCCESS';
    },

    /** Events PayPal has generated for this app's webhooks (pull, no public URL needed). */
    async listWebhookEvents({ startTime, pageSize = 50 } = {}) {
      const q = new URLSearchParams({ page_size: String(pageSize) });
      if (startTime) q.set('start_time', startTime);
      const data = await call(`/v1/notifications/webhooks-events?${q}`);
      return data.events || [];
    },

    async listWebhooks() {
      const data = await call('/v1/notifications/webhooks');
      return data.webhooks || [];
    },

    async createWebhook(url, eventTypes) {
      return call('/v1/notifications/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, event_types: eventTypes.map((name) => ({ name })) }),
      });
    },

    async deleteWebhook(id) {
      return call(`/v1/notifications/webhooks/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    /** Full refund of a capture (used when an order can't be placed after payment). */
    async refundCapture(captureId) {
      const data = await call(`/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'PayPal-Request-Id': randomUUID() },
        body: '{}',
      });
      return { id: data.id, status: data.status };
    },
  };
}
