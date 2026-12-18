# Farm-to-Market Platform: proof of concept

A working proof of concept of the platform described in `Farm-to-Market-Summary.md` (2026-12-18).
It contains the **Supplier, Buyer and Driver apps and the Admin console** on **one shared backend**, with the
pricing, matching, rating, late-delivery and haggle algorithms from the plan.

> **Draft for review.** All prices, volumes and parameters are placeholders from the business plan, not researched data.
> The system is a PoC: there is no sign-in, payments are simulated, and it has not been reviewed for security, legal or
> compliance (Data Privacy Act, RA 11967, BIR, LTFRB). See *Not built yet* below.

## Run it

Needs Node.js 22.13 or later. There are no packages to install.

```powershell
cd farm-to-market
npm start          # http://localhost:3000, data kept in data/farm.db
npm run reset      # same, but wipes and reseeds the demo data first
npm test           # 51 tests: algorithms + end-to-end workflows + HTTP API
```

Pick a role at the top (Supplier / Buyer / Driver / Admin) and a demo user. **Next day ▸** moves the simulated
platform clock forward and runs the daily jobs (payouts, auto-confirm, market price feed, pricing, late check, trip scheduling).

### Demo script (5 minutes)

1. **Buyer**: order 600 kg cabbage A on demand → *Get price and match* shows P_ref, transport, 15% fee, and which
   suppliers were matched with their score → *Place order*. Money is held in escrow.
2. **Driver** (the byahero whose trip is on the delivery date): *Picked up (weighed)*, optionally with a photo.
3. **Next day ▸** until the delivery date, then **Driver**: *Delivered* (try 590 kg).
4. **Buyer**: *Confirm kg accepted*. Short or rejected kilos go back to the wallet as credit.
5. **Next day ▸**: the farmer and driver are paid out. **Admin** shows KPIs, the go/no-go checks and the ledger.
6. Late path: place an order and do **not** pick it up. After the delivery date the late check cuts the price 5% a day
   and the buyer sees *Accept new date* / *Re-source*. At the 20% cap it re-sources automatically.
7. Release 2: **Buyer** → *Haggle with a supplier*; **Supplier** counters; after two offers either side can *Meet halfway*.
   **Driver** (Jun Pasabuy) → *Post a backload trip* and orders without transport that day are loaded onto it.
8. **Admin** → SMS simulator: `PRICE cabbage`, `LIST repolyo A 300 32`, `PICKUPS` (from 09170000001).

## PayPal sandbox payments (optional)

By default buyer prepayments are simulated. To take test payments through **PayPal sandbox** instead, set these
environment variables to the credentials of a sandbox REST app (developer.paypal.com → Apps & Credentials → Sandbox),
then restart the server:

| Variable | Value |
|---|---|
| `Paypal_Client_ID` | Sandbox app client ID (public; sent to the browser for the PayPal buttons) |
| `PaypalSecretKey` | Sandbox app secret (server only; never logged or returned by the API) |
| `PAYPAL_ENV` | Optional. `sandbox` (default) or `live` |

The server prints `Payments: PayPal sandbox (PHP)` on start when it picks them up. The Admin settings panel shows the same.

**Flow.** The buyer gets a quote and the PayPal buttons appear in place of *Place order*. Then:

1. Clicking the button calls `POST /api/payments/paypal/orders`. The server prices the cart again, records a
   *payment intent* and creates a PayPal order for the amount due (total minus wallet credit, in PHP).
2. The buyer approves the payment in the PayPal popup, using a sandbox **personal** test account.
3. `POST /api/payments/paypal/orders/:id/capture` captures the payment. The order is created only after PayPal reports
   `COMPLETED`, and only if the captured amount matches the amount due to the centavo. If prices, stock or wallet credit
   changed in between, the capture is refunded automatically and no order is created.
4. The ledger books the money as `ext:paypal → escrow` with the capture ID. The order stores
   `payment_method = paypal` and `payment_ref = <capture id>`.

While PayPal is on, `POST /api/orders` only accepts orders fully covered by wallet credit (otherwise it returns 402).
Repeat capture calls return the same order.

Not covered yet: haggle deals still use simulated payment, and platform refunds (short or rejected kilos, late cuts,
penalty credits) go to the buyer's wallet credit, not back to PayPal. Farmer payouts are still simulated.

### Sales notifications and PayPal webhooks

**Admin → PayPal sales and events** lists every sale and PayPal event. Each new one also becomes an Admin notification,
and an open Admin page shows a pop-up within 15 seconds.

| Source | Needs a public URL? | What it covers |
|---|---|---|
| `checkout` | No | Every sale made through this site, logged the moment the payment is captured |
| `fetch` (*Fetch events from PayPal* button) | No, but a webhook must be registered | Events PayPal generated for this app's webhook in the last 3 days |
| `webhook` (`POST /api/webhooks/paypal`) | **Yes**: PayPal cannot reach `localhost` | Real-time push of every subscribed event, including ones from outside the site (dashboard refunds, disputes, reversals) |

Subscribed events: `CHECKOUT.ORDER.APPROVED`, `PAYMENT.CAPTURE.COMPLETED / PENDING / DENIED / REFUNDED / REVERSED`,
`CUSTOMER.DISPUTE.CREATED`. Each event is stored once (PayPal retries are ignored). A `PAYMENT.CAPTURE.COMPLETED`
for a sale already logged by the checkout is stored without a second notification. If a buyer paid but closed the
page before the site captured the payment, the webhook finishes the order (or refunds it).

**Turn on real webhooks** once the site has a public HTTPS address, either deployed or through a tunnel such as Cloudflare
Tunnel or ngrok pointing at port 3000:

1. Register the endpoint with PayPal (creates a webhook on your sandbox app):
   `npm run paypal:webhook -- register https://<public-host>/api/webhooks/paypal`
2. Add the printed `PAYPAL_WEBHOOK_ID=...` line to `.env` and restart. The log then says `webhooks on`.
3. Every webhook is checked with PayPal's signature-verification API before it is accepted. Without
   `PAYPAL_WEBHOOK_ID`, the endpoint returns 503.

`npm run paypal:webhook -- list` shows registered webhooks; `delete <id>` removes one. A tunnel URL changes on each restart
unless you have a named tunnel, so delete the old webhook and register the new URL when it changes.

## Google sign-in (optional)

Without Google credentials the site runs in demo mode: no sign-in, and anyone can act as any user. With them, everyone
signs in with Google and can only act as their own account.

| `.env` variable | Value |
|---|---|
| `Google_Client_ID` | OAuth client ID (type *Web application*) from Google Cloud Console → APIs & Services → Credentials |
| `Google_Client_secret` | Its client secret (server only) |
| `Google_Redirect_URL` | e.g. `http://localhost:3000/auth/google/redirect`. The server listens on this path |
| `ADMIN_EMAILS` | Optional, comma-separated. These Google accounts become admins on first sign-in |

In Google Cloud Console, set **Authorized JavaScript origins** to `http://localhost:3000` (no path, no trailing slash)
and **Authorized redirect URIs** to exactly the `Google_Redirect_URL` value. While the OAuth consent screen is in
*Testing*, only the test users listed there can sign in.

**How it works:**
- Server-side authorization code flow with PKCE, a state value tied to a browser cookie, and a nonce.
- The ID token's issuer, audience, expiry and nonce are checked, and the email must be verified.
- The session is an HttpOnly, SameSite=Lax cookie, valid 7 days; only a hash of it is stored.
- On first sign-in a new user picks a role (Buyer, Supplier or Driver), name and location.
- **Admin:** accounts in `ADMIN_EMAILS`. If `ADMIN_EMAILS` is empty, the *first* Google account to set up may choose
  Admin. Set `ADMIN_EMAILS` before anyone else can reach the site.

**Access rules** (enforced by the API, not just hidden in the UI):
- Signed out, only prices, crops and the PayPal webhook are reachable.
- A buyer, supplier or driver can only read and change their own data: orders, wallet, listings, assignments
  (drivers only on their own trips), haggles and PayPal captures.
- Admin pages and actions need the Admin role. Admins can still switch roles and act for any user, which is how
  the seeded demo users stay usable (they have no Google account).
- *Reset demo data* deletes all accounts and signs everyone out.

## Architecture

```
public/            Single-page web client (Supplier, Buyer, Driver, Admin views), vanilla JS, mobile-friendly
src/server.js      HTTP API + static files (node:http)
src/platform.js    Services: listings, orders, assignments, logistics, ledger, jobs, haggle, metrics
src/domain/        Pure algorithms, unit tested
  pricing.js       1. Universal pricing (P_ref)
  matching.js      2. Matching score + order splitting + New-supplier reserve
  rating.js        3. Supplier rating and tiers
  lateness.js      4. Late price cut, no-replacement credit, settlement maths
  haggle.js        5. Haggle rules (Release 2)
src/sms.js         SMS fallback command parser
src/payments/paypal.js  PayPal Orders v2 client (token, create, capture, refund, webhooks)
src/auth/google.js Google sign-in (OAuth 2.0 + PKCE + OpenID Connect)
src/db.js          SQLite schema (node:sqlite)
src/config.js      Every tunable parameter, with its source in the plan
src/seed.js        Demo data: Benguet → Metro Manila, 7 crops, 6 farmers, 5 buyers, 3 drivers
test/              node:test suites
```

The plan's production stack (Flutter/React Native apps, NestJS or FastAPI, PostgreSQL + PostGIS, PayMongo/Xendit) can
replace each layer. The domain modules are pure functions and port directly.

### Money

Every peso moves between two accounts in `transfers`, so all balances always sum to zero (tested).
Accounts: `ext:gcash`, `escrow`, `revenue`, `reserve`, `fees`, `marketing`, `buyer:<id>` (wallet credit),
`farmer:<id>` (pending payout), `driver:<id>`, `transport:pool`.

On buyer confirmation, the escrow for that assignment is split into: farmer payout, transport (to the driver),
commission (to revenue), refund of short/rejected/late-cut amounts (to the buyer wallet), then 1% of the order to the
penalty reserve and ~2% payment fee out of revenue. A replacement supplier who costs more is topped up from the reserve,
so the buyer never pays more than the locked price.

### How the plan's rules are implemented

| Plan rule | Where | Notes |
|---|---|---|
| P_ref = 0.5 P_market + 0.3 P_platform + 0.2 P_ask, ±10% imbalance | `domain/pricing.js` | Missing components are dropped and the weights re-normalised. Imbalance = (committed demand − available supply) / larger of the two |
| Buyer price = P_ref + transport + 15% | `buyerUnitPrice` | ₱40 → ₱51, as in the plan example |
| S = 0.35 Price + 0.25 Distance + 0.25 Reliability + 0.15 Capacity | `domain/matching.js` | Min-max scaled per order line; large lines split greedily |
| Reserve orders for new suppliers | `allocate` | 10% of each line goes to the best New supplier |
| Rating 50/25/25 over 90 days, Gold/Silver/New | `domain/rating.js` | New < 5 jobs; Gold ≥ 90% |
| Late: −5%/day, cap 20%; wait or re-source; replacement at no extra cost; else 10% credit | `lateness.js`, `Platform.resource` | Credit capped at ₱2,000 per order. Auto re-source at the cap |
| Haggle: hidden floor/ceiling, meet halfway after two rounds, ≥ 80% of P_ref | `domain/haggle.js` | A "round" = one offer from either side |
| Fixed trips 3×/week, orders close the day before | `resolveNeedDate`, `generateTrips` | Mon/Wed/Fri |
| Prepay; farmers paid in 24–48 h | `takePayment`, `advanceDay` | Simulated GCash/Maya |
| Photo proof at pickup and delivery; weigh at hub | Driver app | Photos saved to `data/uploads` |
| Pasabuy backload network (Release 2) | `createPasabuyTrip` | Fills orders that have no contracted trip |
| Referral: ₱200 after 3 orders | `payReferrals` | |
| SMS fallback for farmers | `src/sms.js` | Parser only; no SMS gateway |
| Go/no-go: on time ≥ 90%, repeat buyers ≥ 60% | `Platform.metrics` | Admin dashboard |

### Assumptions made where the plan was silent

- **Commission is paid by the buyer** (added on top of P_ref), as the plan currently assumes (open item).
- **Commission base:** 15% of the farmer price, matching the per-kilo example (₱6 on ₱40). The unit-economics table
  takes 15% of the whole ₱8,000 order (₱1,200), which is a larger figure. These two disagree; pick one.
- **Farmers are paid P_ref, not their ask.** The ask only affects matching order and P_ask. Asks more than 10% above P_ref are not matched.
- New suppliers use a 0.7 reliability score until they have 5 completed jobs.
- Unconfirmed deliveries are auto-confirmed at the next day change (stand-in for the 2-hour window).
- "Meet halfway" is binding for both sides when chosen.

## Not built yet

- Sign-in only with Google; no audit log of admin actions or admin user management screen
- Real payouts, PayPal refunds, escrow licence question, official receipts (buyer checkout has PayPal sandbox)
- Real DA price feed (a random walk stands in), SMS/Messenger gateway, maps and routing
- Native Android apps; Tagalog/Ilocano UI
- Privacy notice and consent, data retention, audit log of admin actions
- Co-op commission rate (10–12%), priority listings, buyer subscription, financing

## Deploying online for free (Render)

`render.yaml` describes one **free** Render web service. Nothing to install: Node 22 runs `npm start`.

1. Push this folder to a GitHub repository (`.env` and `data/` are git-ignored, so no secrets or demo data go up).
2. In Render: **New → Blueprint**, pick the repository. Render reads `render.yaml`.
3. Enter the secret values when asked:
   - `Google_Client_ID`, `Google_Client_secret`: same as in `.env`
   - `Google_Redirect_URL`: `https://<your-service>.onrender.com/auth/google/redirect`
   - `ADMIN_EMAILS`: your Google email (comma-separate several)
   - `Paypal_Client_ID`, `PaypalSecretKey`: sandbox keys (optional; without them payments are simulated)
4. In Google Cloud Console add `https://<your-service>.onrender.com` to Authorized JavaScript origins and the redirect URL above to Authorized redirect URIs. While the consent screen is in **Testing**, only listed test users (max 100) can sign in; click **Publish app** to let anyone with a Google account in (the basic email/profile scopes need no Google review).

With `NODE_ENV=production` the server refuses to start if Google sign-in is missing, the redirect URL is not https, or `ADMIN_EMAILS` is empty: otherwise anyone could use the open demo mode or make themselves admin.

**Free-tier limits:** the service sleeps after about 15 minutes without visitors (the next visit takes up to a minute to wake it), and the disk is not persistent: **all data, including accounts, resets on every restart, sleep or deploy**. Keeping data needs a paid persistent disk (set `DATA_DIR` to its mount path) or a move to a hosted database. Payments stay PayPal **sandbox**: no real money.
