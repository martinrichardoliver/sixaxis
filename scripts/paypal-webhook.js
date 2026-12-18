// Manage this app's PayPal webhook subscription (sandbox unless PAYPAL_ENV=live).
// Reads Paypal_Client_ID / PaypalSecretKey from the environment or farm-to-market/.env.
//
//   npm run paypal:webhook -- list
//   npm run paypal:webhook -- register https://<public-host>/api/webhooks/paypal
//   npm run paypal:webhook -- delete <webhook id>
//
// After "register", put the printed id in .env as PAYPAL_WEBHOOK_ID=... and restart the server.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paypalConfigFromEnv, createPayPal, WEBHOOK_EVENTS } from '../src/payments/paypal.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const cfg = paypalConfigFromEnv();
if (!cfg) {
  console.error('Set Paypal_Client_ID and PaypalSecretKey (environment or .env) first.');
  process.exit(1);
}
const pp = createPayPal(cfg);
const [cmd, arg] = process.argv.slice(2);

try {
  if (cmd === 'list') {
    const hooks = await pp.listWebhooks();
    if (!hooks.length) console.log(`No webhooks registered (${cfg.mode}).`);
    for (const h of hooks) console.log(`${h.id}  ${h.url}  [${h.event_types.map((e) => e.name).join(', ')}]`);
  } else if (cmd === 'register') {
    if (!arg || !/^https:\/\/[^/]+\/.+/.test(arg) || /localhost|127\.0\.0\.1/.test(arg)) {
      console.error('Give the public HTTPS URL of the endpoint, e.g. https://abc.trycloudflare.com/api/webhooks/paypal (PayPal cannot reach localhost).');
      process.exit(1);
    }
    const h = await pp.createWebhook(arg, WEBHOOK_EVENTS);
    console.log(`Registered webhook in PayPal ${cfg.mode}: ${h.url}`);
    console.log(`Events: ${WEBHOOK_EVENTS.join(', ')}`);
    console.log(`\nAdd this line to ${envFile} and restart the server:\nPAYPAL_WEBHOOK_ID=${h.id}`);
  } else if (cmd === 'delete') {
    if (!arg) { console.error('Give the webhook id (see "list").'); process.exit(1); }
    await pp.deleteWebhook(arg);
    console.log(`Deleted webhook ${arg}.`);
  } else {
    console.log('Usage: npm run paypal:webhook -- list | register <https-url> | delete <id>');
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
