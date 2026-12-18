// Google sign-in (OAuth 2.0 authorization code flow with PKCE + OpenID Connect). No SDK.
//
// Environment (or farm-to-market/.env):
//   Google_Client_ID       OAuth client ID (Web application) from Google Cloud Console
//   Google_Client_secret   its client secret (server only)
//   Google_Redirect_URL    redirect URI registered in Google Cloud Console, e.g. http://localhost:3000/auth/google/redirect
//                          (optional; default APP_URL/auth/google/callback, APP_URL default http://localhost:3000)
//   ADMIN_EMAILS           optional, comma-separated Google emails that get the Admin role
//
// Docs: https://developers.google.com/identity/openid-connect/openid-connect

import { createHash, randomBytes } from 'node:crypto';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export class AuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}

export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const sha256 = (s) => createHash('sha256').update(s).digest('base64url');

export function googleConfigFromEnv(env = process.env, defaultAppUrl = 'http://localhost:3000') {
  const clientId = env.Google_Client_ID;
  const secret = env.Google_Client_secret;
  if (!clientId || !secret) return null;
  // Google_Redirect_URL must match an "Authorized redirect URI" in Google Cloud Console exactly.
  let redirectUri = env.Google_Redirect_URL?.trim();
  let appUrl = (env.APP_URL || defaultAppUrl).replace(/\/+$/, '');
  if (redirectUri) {
    const u = new URL(redirectUri); // throws on a malformed value
    appUrl = u.origin;
  } else {
    redirectUri = `${appUrl}/auth/google/callback`;
  }
  return {
    clientId,
    secret,
    appUrl,
    redirectUri,
    callbackPath: new URL(redirectUri).pathname, // the server listens for Google's redirect here
    adminEmails: (env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  };
}

function decodeJwtPayload(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length !== 3) throw new AuthError('Google returned a malformed ID token');
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

export function createGoogleAuth(cfg, { fetchImpl = fetch, now = () => Date.now() } = {}) {
  return {
    ...cfg,

    /** Starts a sign-in: returns the Google URL and the secrets to keep until the callback. */
    begin() {
      const state = randomToken();
      const verifier = randomToken(48);
      const nonce = randomToken();
      const q = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: cfg.redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state,
        nonce,
        code_challenge: sha256(verifier),
        code_challenge_method: 'S256',
        prompt: 'select_account',
      });
      return { url: `${AUTH_URL}?${q}`, state, verifier, nonce };
    },

    /**
     * Exchanges the code for tokens and checks the ID token.
     * The token comes straight from Google's token endpoint over TLS, which OpenID Connect
     * accepts in place of a signature check (Core 1.0 §3.1.3.7); issuer, audience, expiry and nonce are still checked.
     */
    async finish({ code, verifier, nonce }) {
      let res;
      try {
        res = await fetchImpl(TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code, client_id: cfg.clientId, client_secret: cfg.secret, redirect_uri: cfg.redirectUri,
            grant_type: 'authorization_code', code_verifier: verifier,
          }).toString(),
        });
      } catch (e) {
        throw new AuthError(`Could not reach Google: ${e.message}`, 502);
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new AuthError(`Google sign-in failed: ${data.error_description || data.error || res.status}`);

      const c = decodeJwtPayload(data.id_token);
      if (!ISSUERS.includes(c.iss)) throw new AuthError('ID token has the wrong issuer');
      const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
      if (!aud.includes(cfg.clientId)) throw new AuthError('ID token was not issued for this app');
      if (!(c.exp * 1000 > now())) throw new AuthError('ID token has expired');
      if (c.nonce !== nonce) throw new AuthError('ID token nonce does not match');
      if (!c.email || c.email_verified !== true) throw new AuthError('Your Google email address is not verified');
      return { sub: c.sub, email: c.email.toLowerCase(), name: c.name || c.email, picture: c.picture || null };
    },
  };
}
