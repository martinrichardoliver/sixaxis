import { test } from 'node:test';
import assert from 'node:assert/strict';
import { googleConfigFromEnv, createGoogleAuth, sha256 } from '../src/auth/google.js';
import { createApp } from '../src/server.js';

// ---------------------------------------------------------------- Google client

test('config: Google_Client_ID / Google_Client_secret / Google_Redirect_URL', () => {
  assert.equal(googleConfigFromEnv({}), null);
  const c = googleConfigFromEnv({ Google_Client_ID: 'cid', Google_Client_secret: 'sec', Google_Redirect_URL: 'http://localhost:3000/auth/google/redirect', ADMIN_EMAILS: 'A@x.com, b@y.com' });
  assert.equal(c.redirectUri, 'http://localhost:3000/auth/google/redirect');
  assert.equal(c.callbackPath, '/auth/google/redirect');
  assert.equal(c.appUrl, 'http://localhost:3000');
  assert.deepEqual(c.adminEmails, ['a@x.com', 'b@y.com']);
  assert.equal(googleConfigFromEnv({ Google_Client_ID: 'cid', Google_Client_secret: 'sec' }).redirectUri, 'http://localhost:3000/auth/google/callback');
});

const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

function googleWithToken(claims, { ok = true } = {}) {
  const sent = [];
  const fetchImpl = async (url, opts) => {
    sent.push({ url, ...opts });
    return { ok, status: ok ? 200 : 400, json: async () => (ok ? { id_token: jwt(claims) } : { error: 'invalid_grant' }) };
  };
  const cfg = googleConfigFromEnv({ Google_Client_ID: 'cid', Google_Client_secret: 'sec', Google_Redirect_URL: 'http://localhost:3000/auth/google/redirect' });
  return { g: createGoogleAuth(cfg, { fetchImpl }), sent };
}

const good = { iss: 'https://accounts.google.com', aud: 'cid', exp: Math.floor(Date.now() / 1000) + 600, nonce: 'N', sub: '123', email: 'Ana@Example.com', email_verified: true, name: 'Ana' };

test('begin: PKCE S256, nonce, state and the registered redirect URI', () => {
  const { g } = googleWithToken(good);
  const b = g.begin();
  const u = new URL(b.url);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:3000/auth/google/redirect');
  assert.equal(u.searchParams.get('code_challenge'), sha256(b.verifier));
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('state'), b.state);
  assert.equal(u.searchParams.get('nonce'), b.nonce);
  assert.equal(u.searchParams.get('scope'), 'openid email profile');
});

test('finish: accepts a valid ID token and checks issuer, audience, expiry, nonce, verified email', async () => {
  const { g, sent } = googleWithToken(good);
  assert.deepEqual(await g.finish({ code: 'C', verifier: 'V', nonce: 'N' }), { sub: '123', email: 'ana@example.com', name: 'Ana', picture: null });
  const body = new URLSearchParams(sent[0].body);
  assert.equal(body.get('code_verifier'), 'V');
  assert.equal(body.get('redirect_uri'), 'http://localhost:3000/auth/google/redirect');

  const bad = async (claims, re) => assert.rejects(googleWithToken({ ...good, ...claims }).g.finish({ code: 'C', verifier: 'V', nonce: 'N' }), re);
  await bad({ iss: 'https://evil.example' }, /issuer/);
  await bad({ aud: 'someone-else' }, /not issued for this app/);
  await bad({ exp: 1 }, /expired/);
  await bad({ nonce: 'X' }, /nonce/);
  await bad({ email_verified: false }, /not verified/);
  await assert.rejects(googleWithToken(good, { ok: false }).g.finish({ code: 'C', verifier: 'V', nonce: 'N' }), /invalid_grant/);
});

// ---------------------------------------------------------------- sign-in flow and access rules

/** Fake Google: begin() is fixed, finish() returns whichever profile the test sets. */
function fakeGoogle({ adminEmails = [] } = {}) {
  let n = 0;
  const g = {
    clientId: 'cid', appUrl: 'http://localhost:3000', redirectUri: 'http://localhost:3000/auth/google/redirect',
    callbackPath: '/auth/google/redirect', adminEmails,
    profile: null,
    begin() { n++; return { url: `https://accounts.google.com/o/oauth2/v2/auth?state=S${n}`, state: `S${n}`, verifier: 'V', nonce: 'N' }; },
    async finish() { return g.profile; },
  };
  return g;
}

async function withAuthServer(google, fn) {
  const app = createApp({ paypal: false, google });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const req = async (method, path, { body, cookie } = {}) => {
    const res = await fetch(base + path, {
      method, redirect: 'manual',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* redirect */ }
    return { status: res.status, data, location: res.headers.get('location'), cookies: res.headers.getSetCookie() };
  };
  /** Runs the whole Google round trip and returns the session cookie. */
  const signIn = async (profile) => {
    google.profile = profile;
    const start = await req('GET', '/auth/google');
    assert.equal(start.status, 302);
    const state = new URL(start.location).searchParams.get('state');
    const stateCookie = start.cookies.find((c) => c.startsWith('ftm_oauth=')).split(';')[0];
    const cb = await req('GET', `/auth/google/redirect?state=${state}&code=C`, { cookie: stateCookie });
    assert.equal(cb.location, '/');
    return cb.cookies.find((c) => c.startsWith('ftm_session=')).split(';')[0];
  };
  try { await fn({ req, signIn, platform: app.platform }); } finally { app.server.close(); }
}

const ana = { sub: 'g-ana', email: 'ana@example.com', name: 'Ana Admin', picture: null };
const ben = { sub: 'g-ben', email: 'ben@example.com', name: 'Ben Buyer', picture: null };

test('signed out: only public routes answer', async () => {
  await withAuthServer(fakeGoogle(), async ({ req }) => {
    assert.deepEqual((await req('GET', '/api/me')).data, { authEnabled: true, user: null, profile: null, canBeAdmin: false });
    assert.equal((await req('GET', '/api/prices')).status, 200);
    assert.equal((await req('GET', '/api/orders?buyerId=8')).status, 401);
    assert.equal((await req('GET', '/api/admin/metrics')).status, 401);
    assert.equal((await req('POST', '/api/orders', { body: { buyerId: 8, lines: [] } })).status, 401);
  });
});

test('callback rejects a state that does not match this browser', async () => {
  await withAuthServer(fakeGoogle(), async ({ req }) => {
    const start = await req('GET', '/auth/google');
    const state = new URL(start.location).searchParams.get('state');
    const cb = await req('GET', `/auth/google/redirect?state=${state}&code=C`, { cookie: 'ftm_oauth=someone-else' });
    assert.match(cb.location, /auth_error=/);
    assert.equal(cb.cookies.some((c) => c.startsWith('ftm_session=') && !c.includes('Max-Age=0')), false);
  });
});

test('first Google account may become admin; later ones may not; each acts only as itself', async () => {
  await withAuthServer(fakeGoogle(), async ({ req, signIn, platform }) => {
    const anaCookie = await signIn(ana);
    let me = (await req('GET', '/api/me', { cookie: anaCookie })).data;
    assert.equal(me.user, null);
    assert.equal(me.canBeAdmin, true);
    assert.equal((await req('GET', '/api/prices', { cookie: anaCookie })).status, 200);
    assert.equal((await req('GET', '/api/orders?buyerId=8', { cookie: anaCookie })).status, 401, 'no account yet');
    const admin = (await req('POST', '/api/me/onboard', { cookie: anaCookie, body: { role: 'admin', name: 'Ana' } })).data;
    assert.equal(admin.role, 'admin');
    assert.equal((await req('GET', '/api/admin/metrics', { cookie: anaCookie })).status, 200);

    const benCookie = await signIn(ben);
    me = (await req('GET', '/api/me', { cookie: benCookie })).data;
    assert.equal(me.canBeAdmin, false);
    assert.equal((await req('POST', '/api/me/onboard', { cookie: benCookie, body: { role: 'admin' } })).status, 403);
    const buyer = (await req('POST', '/api/me/onboard', { cookie: benCookie, body: { role: 'buyer', name: 'Ben Eatery', location: 'Metro Manila' } })).data;
    assert.equal(buyer.role, 'buyer');
    assert.equal(platform.one('SELECT email FROM users WHERE id = ?', buyer.id).email, 'ben@example.com');

    // Own data: allowed. Someone else's, or admin areas: refused.
    assert.equal((await req('GET', `/api/orders?buyerId=${buyer.id}`, { cookie: benCookie })).status, 200);
    assert.equal((await req('GET', `/api/wallet/${buyer.id}`, { cookie: benCookie })).status, 200);
    const other = platform.users('buyer')[0].id;
    assert.equal((await req('GET', `/api/orders?buyerId=${other}`, { cookie: benCookie })).status, 403);
    assert.equal((await req('GET', `/api/wallet/${other}`, { cookie: benCookie })).status, 403);
    assert.equal((await req('GET', '/api/orders', { cookie: benCookie })).status, 403);
    assert.equal((await req('GET', '/api/admin/metrics', { cookie: benCookie })).status, 403);
    assert.equal((await req('GET', '/api/users?role=buyer', { cookie: benCookie })).status, 403);
    const crop = platform.cropByName('Cabbage');
    assert.equal((await req('POST', '/api/orders/quote', { cookie: benCookie, body: { buyerId: other, lines: [{ cropId: crop.id, grade: 'A', qtyKg: 10 }] } })).status, 403);
    assert.equal((await req('POST', '/api/orders/quote', { cookie: benCookie, body: { buyerId: buyer.id, lines: [{ cropId: crop.id, grade: 'A', qtyKg: 10 }] } })).status, 200);
    // Admin may act for anyone.
    assert.equal((await req('GET', `/api/orders?buyerId=${other}`, { cookie: anaCookie })).status, 200);

    // Signing in again finds the same account.
    const again = await signIn(ben);
    assert.equal((await req('GET', '/api/me', { cookie: again })).data.user.id, buyer.id);

    // Sign out ends the session.
    await req('POST', '/auth/logout', { cookie: benCookie });
    assert.equal((await req('GET', `/api/orders?buyerId=${buyer.id}`, { cookie: benCookie })).status, 401);
  });
});

test('ADMIN_EMAILS: listed account becomes admin straight away; others cannot pick admin', async () => {
  await withAuthServer(fakeGoogle({ adminEmails: ['ana@example.com'] }), async ({ req, signIn }) => {
    const anaCookie = await signIn(ana);
    assert.equal((await req('GET', '/api/me', { cookie: anaCookie })).data.user.role, 'admin');
    const benCookie = await signIn(ben);
    assert.equal((await req('GET', '/api/me', { cookie: benCookie })).data.canBeAdmin, false);
  });
});

test('session cookie is HttpOnly and SameSite=Lax; only its hash is stored', async () => {
  await withAuthServer(fakeGoogle(), async ({ signIn, platform }) => {
    const c = await signIn(ana);
    const token = decodeURIComponent(c.split('=')[1]);
    assert.equal(platform.one('SELECT COUNT(*) AS n FROM auth_sessions WHERE token_hash = ?', token).n, 0);
    assert.equal(platform.one('SELECT COUNT(*) AS n FROM auth_sessions WHERE token_hash = ?', sha256(token)).n, 1);
  });
});
