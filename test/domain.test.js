import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS as cfg } from '../src/config.js';
import { referencePrice, buyerUnitPrice, platformPrice } from '../src/domain/pricing.js';
import { allocate, scoreCandidates } from '../src/domain/matching.js';
import { supplierRating, assignmentScores } from '../src/domain/rating.js';
import { lateCut, noReplacementCredit, settle } from '../src/domain/lateness.js';
import { evaluateOffer, canMeetHalfway, meetHalfwayPrice } from '../src/domain/haggle.js';
import { nextTripDay, diffDays } from '../src/domain/util.js';

test('reference price uses the 0.5 / 0.3 / 0.2 weights', () => {
  const r = referencePrice({ pMarket: 50, pPlatform: 40, pAsk: 30 }, cfg);
  assert.equal(r.pRef, 0.5 * 50 + 0.3 * 40 + 0.2 * 30); // 43
  assert.equal(r.adjustment, 0);
});

test('reference price re-normalises weights when a component is missing', () => {
  const r = referencePrice({ pMarket: 50, pPlatform: null, pAsk: 30 }, cfg);
  assert.equal(r.pRef, Math.round(((0.5 * 50 + 0.2 * 30) / 0.7) * 100) / 100);
  assert.equal(referencePrice({ pMarket: null, pPlatform: null, pAsk: null }, cfg), null);
});

test('supply/demand imbalance adjusts by at most ±10%', () => {
  assert.equal(referencePrice({ pMarket: 100, supplyKg: 0, demandKg: 500 }, cfg).pRef, 110);
  assert.equal(referencePrice({ pMarket: 100, supplyKg: 1000, demandKg: 0 }, cfg).pRef, 90);
  assert.equal(referencePrice({ pMarket: 100, supplyKg: 1000, demandKg: 500 }, cfg).pRef, 95);
});

test('buyer price matches the plan example: ₱40 farmer + ₱5 transport + ₱6 commission = ₱51', () => {
  assert.deepEqual(buyerUnitPrice(40, cfg), { farmer: 40, transport: 5, commission: 6, buyer: 51 });
});

test('platform price is quantity-weighted', () => {
  assert.equal(platformPrice([{ price: 40, qtyKg: 300 }, { price: 50, qtyKg: 100 }]), 42.5);
  assert.equal(platformPrice([]), null);
});

const cand = (o) => ({ listingId: o.id, supplierId: o.id, ask: 30, distanceKm: 100, reliability: 0.8, available: 1000, isNew: false, ...o });

test('matching score combines price, distance, reliability and capacity', () => {
  const ranked = scoreCandidates([
    cand({ id: 1, ask: 30, distanceKm: 100, reliability: 1 }),
    cand({ id: 2, ask: 40, distanceKm: 200, reliability: 0.5 }),
  ], 500, cfg);
  assert.equal(ranked[0].listingId, 1);
  assert.equal(ranked[0].score, 1); // best on every factor
  assert.equal(ranked[1].score, 0.25 * 0.5 + 0.15 * 1); // worst price and distance
});

test('large orders are split across suppliers', () => {
  const { allocations, unfilled } = allocate([
    cand({ id: 1, available: 300, reliability: 1 }),
    cand({ id: 2, available: 300 }),
    cand({ id: 3, available: 300 }),
  ], 700, cfg);
  assert.equal(unfilled, 0);
  assert.equal(allocations.reduce((s, a) => s + a.qty, 0), 700);
  assert.equal(allocations.length, 3);
});

test('unfilled quantity is reported when supply is short', () => {
  const { unfilled } = allocate([cand({ id: 1, available: 100 })], 250, cfg);
  assert.equal(unfilled, 150);
});

test('a share of each line is reserved for New suppliers', () => {
  const { allocations } = allocate([
    cand({ id: 1, reliability: 1 }),
    cand({ id: 2, reliability: 0.7, isNew: true, ask: 35, distanceKm: 150 }),
  ], 1000, cfg);
  const newbie = allocations.find((a) => a.listingId === 2);
  assert.equal(newbie.qty, 100); // 10%
  assert.equal(allocations.find((a) => a.listingId === 1).qty, 900);
});

test('rating: on-time 50%, quantity 25%, quality 25%; tiers', () => {
  const ok = { status: 'confirmed', dueDate: '2026-12-01', deliveredOn: '2026-12-01', qtyKg: 100, deliveredKg: 100, acceptedKg: 100 };
  const late = { ...ok, deliveredOn: '2026-12-02', acceptedKg: 80 };
  assert.deepEqual(assignmentScores(late), { onTime: 0, quantity: 1, quality: 0.8 });
  assert.deepEqual(assignmentScores({ status: 'failed' }), { onTime: 0, quantity: 0, quality: 0 });

  const r = supplierRating([ok, ok, ok, ok, late], '2026-12-10', cfg);
  assert.equal(r.jobs, 5);
  assert.equal(r.score, Math.round((0.5 * 0.8 + 0.25 * 1 + 0.25 * 0.96) * 1000) / 1000);
  assert.equal(r.tier, 'Silver');
  assert.equal(supplierRating([ok, ok, ok, ok, ok], '2026-12-10', cfg).tier, 'Gold');
  assert.equal(supplierRating([ok], '2026-12-10', cfg).tier, 'New');
  // Rolling 90-day window
  assert.equal(supplierRating([ok], '2027-06-01', cfg).jobs, 0);
});

test('late price cut: 5% a day, capped at 20%', () => {
  assert.equal(lateCut(0, cfg), 0);
  assert.equal(lateCut(1, cfg), 0.05);
  assert.equal(lateCut(3, cfg), 0.15);
  assert.equal(lateCut(9, cfg), 0.2);
});

test('no-replacement credit is 10% of the line value, capped per order', () => {
  assert.equal(noReplacementCredit(5000, cfg), 500);
  assert.equal(noReplacementCredit(50000, cfg), cfg.penaltyCapPerOrder);
});

test('settlement balances: escrow out = held + reserve gap', () => {
  const s = settle({ heldKg: 100, acceptedKg: 90, lineFarmerPrice: 40, assignmentFarmerPrice: 44, transport: 5, cut: 0 }, cfg);
  assert.equal(s.held, 5100);
  assert.equal(s.buyerDue, 90 * 51);
  assert.equal(s.gap, 90 * 4); // replacement cost more; reserve covers it, buyer pays no more
  const out = s.refund + s.farmerPay + s.transport + s.commission;
  assert.ok(Math.abs(out - (s.held + s.gap)) < 0.01);
});

test('late cut lowers both farmer pay and buyer price', () => {
  const s = settle({ heldKg: 100, acceptedKg: 100, lineFarmerPrice: 40, assignmentFarmerPrice: 40, transport: 5, cut: 0.1 }, cfg);
  assert.equal(s.farmerPay, 3600);
  assert.equal(s.buyerDue, 3600 + 540 + 500);
  assert.equal(s.refund, 5100 - 4640);
});

test('haggle: floor at 80% of P_ref, auto-accept on hidden limits, meet halfway', () => {
  const base = { pRef: 50, supplierFloor: 42, buyerCeiling: 45, offers: [] };
  assert.equal(evaluateOffer({ ...base, side: 'buyer', price: 39 }, cfg).ok, false);
  assert.deepEqual(evaluateOffer({ ...base, side: 'buyer', price: 40 }, cfg), { ok: true, accepted: false, price: 40 });
  assert.equal(evaluateOffer({ ...base, side: 'buyer', price: 43 }, cfg).accepted, true);
  assert.equal(evaluateOffer({ ...base, side: 'supplier', price: 44 }, cfg).accepted, true);
  const offers = [{ side: 'buyer', price: 40 }, { side: 'supplier', price: 48 }];
  assert.equal(evaluateOffer({ ...base, side: 'supplier', price: 47, offers }, cfg).ok, false); // not your turn
  assert.equal(canMeetHalfway(offers.slice(0, 1), cfg), false);
  assert.equal(canMeetHalfway(offers, cfg), true);
  assert.equal(meetHalfwayPrice(offers), 44);
});

test('trip days: next Mon/Wed/Fri on or after a date', () => {
  assert.equal(nextTripDay('2026-12-19', [1, 3, 5]), '2026-12-21'); // Sat -> Mon
  assert.equal(nextTripDay('2026-12-23', [1, 3, 5]), '2026-12-23'); // Wed
  assert.equal(diffDays('2026-12-25', '2026-12-18'), 7);
});
