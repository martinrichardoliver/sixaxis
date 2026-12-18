import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Platform } from '../src/platform.js';
import { handleSms } from '../src/sms.js';
import { createApp } from '../src/server.js';

// Small deterministic world: 1 crop, 3 suppliers, 2 buyers, 1 contracted driver.
let p, cab, s1, s2, s3, b1, b2, drv;
beforeEach(() => {
  p = new Platform(openDb(':memory:'), { startDate: '2026-12-18', random: () => 0.5 }); // Friday
  cab = p.createCrop('Cabbage', 'Repolyo');
  p.setMarketPrice(cab, 'A', '2026-12-18', 50);
  s1 = p.createUser({ role: 'supplier', name: 'S1', lat: 16.45, lng: 120.59, phone: '091' }).id;
  s2 = p.createUser({ role: 'supplier', name: 'S2', lat: 16.70, lng: 120.83 }).id;
  s3 = p.createUser({ role: 'supplier', name: 'S3', lat: 16.40, lng: 120.60 }).id;
  b1 = p.createUser({ role: 'buyer', name: 'B1', lat: 14.65, lng: 121.05 }).id;
  b2 = p.createUser({ role: 'buyer', name: 'B2', lat: 14.55, lng: 121.02, referredBy: b1 }).id;
  drv = p.createUser({ role: 'driver', name: 'D', businessType: 'contracted', area: 'Benguet' }).id;
  p.transfer('ext:capital', 'reserve', 200000, 'reserve_seed');
  p.createListing(s1, { cropId: cab, grade: 'A', qtyKg: 300, askPrice: 35, harvestDate: '2026-12-18' });
  p.createListing(s2, { cropId: cab, grade: 'A', qtyKg: 300, askPrice: 38, harvestDate: '2026-12-18' });
  p.createListing(s3, { cropId: cab, grade: 'A', qtyKg: 300, askPrice: 36, harvestDate: '2026-12-18', haggleFloor: 40 });
  p.generateTrips();
});

const sumBalances = () => {
  // Every transfer moves money between two accounts, so all balances net to zero.
  const accts = p.all('SELECT from_acct AS a FROM transfers UNION SELECT to_acct FROM transfers').map((r) => r.a);
  return Math.round(accts.reduce((s, a) => s + p.balance(a), 0) * 100) / 100 + 0;
};

function deliverAll(order, { acceptedRatio = 1 } = {}) {
  for (const a of order.lines.flatMap((l) => l.assignments)) {
    p.pickup(a.id, { pickedKg: a.qty_kg });
    p.deliver(a.id, { deliveredKg: a.qty_kg });
    p.confirm(a.id, { acceptedKg: a.qty_kg * acceptedRatio });
  }
}

test('order: on-demand goes to next trip day, prices are locked, money held in escrow', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 500 }] });
  assert.equal(o.need_date, '2026-12-21'); // Monday trip; orders close the day before
  const line = o.lines[0];
  assert.equal(line.qty_assigned, 500);
  assert.equal(line.buyer_unit_price, Math.round((line.farmer_price * 1.15 + 5) * 100) / 100);
  assert.ok(line.assignments.length >= 2, 'split across suppliers');
  assert.ok(line.assignments.every((a) => a.driver_id === drv), 'put on the contracted trip');
  assert.equal(p.balance('escrow'), o.paid_total);
  assert.equal(sumBalances(), 0);
});

test('delivery and confirmation pay farmer, driver and platform; escrow empties', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 200 }] });
  while (p.today() < o.need_date) p.advanceDay();
  deliverAll(o);
  assert.equal(p.balance('escrow'), 0);
  const a = o.lines[0].assignments[0];
  assert.equal(p.balance(`farmer:${a.supplier_id}`), Math.round(a.qty_kg * a.farmer_price * 100) / 100);
  assert.equal(p.balance(`driver:${drv}`), 200 * 5);
  assert.ok(p.balance('revenue') > 0);
  assert.equal(p.order(o.id).status, 'closed');
  // Payout the next day
  p.advanceDay();
  assert.equal(p.balance(`farmer:${a.supplier_id}`), 0);
  assert.equal(sumBalances(), 0);
  assert.equal(p.supplierRating(a.supplier_id).jobs, 1);
});

test('rejected kilos are refunded to the buyer wallet and lower the quality score', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 100 }] });
  while (p.today() < o.need_date) p.advanceDay();
  deliverAll(o, { acceptedRatio: 0.8 });
  const unit = o.lines[0].buyer_unit_price;
  assert.equal(p.balance(`buyer:${b1}`), Math.round(20 * unit * 100) / 100);
  const sid = o.lines[0].assignments[0].supplier_id;
  assert.equal(p.supplierRating(sid).quality, 0.8);
  // Wallet credit is used first on the next order
  const o2 = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 50 }] });
  assert.ok(o2.paid_total > 0);
  assert.equal(p.balance(`buyer:${b1}`), 0);
});

test('late delivery: price drops 5% a day and the buyer can wait', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 100 }] });
  const a = o.lines[0].assignments[0];
  while (p.today() <= o.need_date) p.advanceDay(); // one day past due
  assert.equal(p.assignment(a.id).days_late, 1);
  assert.equal(p.assignment(a.id).price_cut, 0.05);
  p.lateDecision(a.id, b1, 'wait');
  p.advanceDay();
  assert.equal(p.assignment(a.id).price_cut, 0.1);
  p.pickup(a.id, { pickedKg: 100 });
  p.deliver(a.id, { deliveredKg: 100 });
  const { settlement } = p.confirm(a.id, { acceptedKg: 100 });
  assert.equal(settlement.farmerPay, Math.round(100 * a.farmer_price * 0.9 * 100) / 100);
  assert.ok(settlement.refund > 0, 'buyer gets the cut back');
  assert.equal(p.supplierRating(a.supplier_id).onTime, 0);
  assert.equal(sumBalances(), 0);
});

test('supplier-reported delay applies the cut at once', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 100 }] });
  const a = o.lines[0].assignments[0];
  const r = p.reportDelay(a.id, a.supplier_id, 2);
  assert.equal(r.price_cut, 0.1);
  assert.equal(r.expected_date, '2026-12-23');
});

test('re-sourcing: late supplier replaced, buyer pays no more than the original price', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 100 }] });
  const a = o.lines[0].assignments[0];
  while (p.today() <= o.need_date) p.advanceDay();
  const paidBefore = o.paid_total;
  const r = p.lateDecision(a.id, b1, 'resource');
  assert.equal(r.unfilled, 0);
  assert.equal(r.replacedBy.length, 1);
  assert.equal(p.assignment(a.id).status, 'replaced');
  const repl = p.assignment(r.replacedBy[0]);
  assert.notEqual(repl.supplier_id, a.supplier_id);
  assert.equal(repl.replaces_id, a.id);
  // Deliver the replacement; buyer is charged at most the original amount.
  while (p.today() < repl.due_date) p.advanceDay();
  p.pickup(repl.id, { pickedKg: 100 });
  p.deliver(repl.id, { deliveredKg: 100 });
  const { settlement } = p.confirm(repl.id, { acceptedKg: 100 });
  assert.ok(settlement.buyerDue <= paidBefore + 0.01);
  assert.equal(p.balance('escrow'), 0);
  assert.equal(p.supplierRating(a.supplier_id).score, 0, 'late supplier rating drops');
  assert.equal(sumBalances(), 0);
});

test('no replacement: buyer refunded plus 10% credit from the reserve', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 900 }] }); // takes all supply
  const a = o.lines[0].assignments[0];
  while (p.today() <= o.need_date) p.advanceDay();
  const reserveBefore = p.balance('reserve');
  const r = p.lateDecision(a.id, b1, 'resource');
  assert.equal(r.replacedBy.length, 0);
  assert.equal(r.unfilled, a.qty_kg);
  const value = a.qty_kg * o.lines[0].buyer_unit_price;
  assert.equal(r.credit, Math.min(2000, Math.round(value * 0.1 * 100) / 100));
  assert.equal(p.balance(`buyer:${b1}`), Math.round((value + r.credit) * 100) / 100);
  assert.equal(p.balance('reserve'), Math.round((reserveBefore - r.credit) * 100) / 100);
  assert.equal(p.assignment(a.id).status, 'failed');
  assert.equal(sumBalances(), 0);
});

test('late check re-sources automatically once the cut hits the 20% cap', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 100 }] });
  const a = o.lines[0].assignments[0];
  for (let i = 0; i < 7; i++) p.advanceDay(); // 4+ days late
  assert.notEqual(p.assignment(a.id).status, 'assigned');
});

test('orders close the day before; pre-order dates snap to a trip day', () => {
  assert.throws(() => p.quote(b1, { kind: 'preorder', needDate: '2026-12-18', lines: [{ cropId: cab, grade: 'A', qtyKg: 10 }] }), /close the day before/);
  assert.equal(p.quote(b1, { kind: 'preorder', needDate: '2026-12-22', lines: [{ cropId: cab, grade: 'A', qtyKg: 10 }] }).needDate, '2026-12-23');
});

test('overpriced asks are not matched', () => {
  const s4 = p.createUser({ role: 'supplier', name: 'Pricey', lat: 16.4, lng: 120.6 }).id;
  p.createListing(s4, { cropId: cab, grade: 'A', qtyKg: 5000, askPrice: 500 });
  const q = p.quote(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 100 }] });
  assert.ok(q.lines[0].allocations.every((a) => a.supplierId !== s4));
});

test('haggle: auto-accepts at the supplier hidden floor and creates an order', () => {
  const listing = p.listings({ supplierId: s3 })[0];
  const pRef = p.refPrice(cab, 'A');
  assert.throws(() => p.startHaggle(b1, { listingId: listing.id, qtyKg: 50, price: pRef * 0.5 }), /80%/);
  let h = p.startHaggle(b1, { listingId: listing.id, qtyKg: 50, price: 39 });
  assert.equal(h.status, 'open');
  h = p.haggleOffer(h.id, s3, 46);
  assert.equal(h.canMeetHalfway, true);
  h = p.haggleHalfway(h.id, b1);
  assert.equal(h.status, 'agreed');
  assert.equal(h.agreed_price, 42.5);
  const o = p.order(h.order_id);
  assert.equal(o.lines[0].farmer_price, 42.5);
  assert.equal(o.lines[0].assignments[0].supplier_id, s3);
  // Hidden limits are not shown to the other side
  assert.equal('haggle_floor' in p.haggles(b1)[0], false);
  assert.equal('buyer_ceiling' in p.haggles(s3)[0], false);
});

test('pasabuy trip picks up orders that have no transport', () => {
  p.run("DELETE FROM trips WHERE kind = 'contracted'");
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 100 }] });
  assert.equal(o.lines[0].assignments[0].trip_id, null);
  const pas = p.createUser({ role: 'driver', name: 'Jun', businessType: 'pasabuy' }).id;
  const t = p.createPasabuyTrip(pas, { fromArea: 'Benguet', toArea: 'Metro Manila', date: o.need_date, capacityKg: 500 });
  assert.equal(t.load_kg, 100);
  assert.equal(p.assignment(o.lines[0].assignments[0].id).driver_id, pas);
});

test('Release 2 features can be switched off', () => {
  p.updateConfig({ release2: false });
  const listing = p.listings({ supplierId: s3 })[0];
  assert.throws(() => p.startHaggle(b1, { listingId: listing.id, qtyKg: 10, price: 40 }), /Release 2/);
});

test('referral credit after the referred buyer completes 3 orders', () => {
  for (let i = 0; i < 3; i++) {
    const o = p.createOrder(b2, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 20 }] });
    while (p.today() < o.need_date) p.advanceDay();
    deliverAll(o);
  }
  p.advanceDay();
  assert.equal(p.balance(`buyer:${b1}`), 200);
});

test('metrics report the go/no-go checks', () => {
  const o = p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 100 }] });
  while (p.today() < o.need_date) p.advanceDay();
  deliverAll(o);
  p.createOrder(b1, { kind: 'ondemand', lines: [{ cropId: cab, grade: 'A', qtyKg: 10 }] });
  const m = p.metrics();
  assert.equal(m.onTimeRate, 1);
  assert.equal(m.repeatBuyerRate, 1);
  assert.equal(m.goNoGo.onTime.pass, true);
});

test('SMS: price check and listing by text', () => {
  assert.match(handleSms(p, '091', 'PRICE cabbage'), /Cabbage A today: you get P/);
  assert.match(handleSms(p, '091', 'list repolyo A 200 34'), /Listed #\d+: 200 kg Cabbage A/);
  assert.match(handleSms(p, '000', 'PRICE cabbage'), /not registered/);
});

test('HTTP API: seeded server answers and rejects bad input', async () => {
  const { server } = createApp({ paypal: false, google: false });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const prices = await (await fetch(`${base}/api/prices`)).json();
    assert.ok(prices.length >= 7);
    const buyers = await (await fetch(`${base}/api/users?role=buyer`)).json();
    const res = await fetch(`${base}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ buyerId: buyers[0].id, kind: 'ondemand', lines: [{ cropId: prices[0].crop_id, grade: 'A', qtyKg: 100 }] }) });
    assert.equal(res.status, 200);
    const bad = await fetch(`${base}/api/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ buyerId: buyers[0].id, lines: [] }) });
    assert.equal(bad.status, 400);
    const page = await fetch(`${base}/`);
    assert.match(await page.text(), /Farm-to-Market/);
    assert.equal((await fetch(`${base}/../package.json`)).status, 404);
  } finally {
    server.close();
  }
});
