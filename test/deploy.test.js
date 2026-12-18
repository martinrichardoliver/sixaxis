import test from 'node:test';
import assert from 'node:assert/strict';
import { productionProblems } from '../src/server.js';
import { googleConfigFromEnv } from '../src/auth/google.js';

const base = { Google_Client_ID: 'id', Google_Client_secret: 'secret' };

test('outside production nothing is checked', () => {
  assert.deepEqual(productionProblems({}, null), []);
});

test('production refuses demo mode, http redirect and missing admins', () => {
  assert.equal(productionProblems({ NODE_ENV: 'production' }, null).length, 1);
  const env = { ...base, NODE_ENV: 'production', Google_Redirect_URL: 'http://localhost:3000/auth/google/redirect' };
  const p = productionProblems(env, googleConfigFromEnv(env));
  assert.equal(p.length, 2);
  assert.match(p.join(' '), /https/);
  assert.match(p.join(' '), /ADMIN_EMAILS/);
});

test('production passes with https redirect and admins', () => {
  const env = { ...base, NODE_ENV: 'production', Google_Redirect_URL: 'https://ftm.onrender.com/auth/google/redirect', ADMIN_EMAILS: 'a@example.com' };
  assert.deepEqual(productionProblems(env, googleConfigFromEnv(env)), []);
});
