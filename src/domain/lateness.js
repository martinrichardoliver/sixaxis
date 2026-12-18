// Algorithm 4: late delivery.
//  1. Price drops 5% a day, capped at 20%.
//  2. Buyer accepts the new date or asks for re-sourcing.
//  3. The system re-runs matching without the late supplier.
//  4. If a replacement is found, the buyer pays no more than the original price (reserve covers any gap).
//  5. If none is found, the buyer gets a 10% credit and the supplier's rating drops.

import { round2 } from './util.js';

export function lateCut(daysLate, cfg) {
  if (!(daysLate > 0)) return 0;
  return Math.min(cfg.lateCutCap, round2(cfg.lateCutPerDay * daysLate));
}

/** Credit owed to the buyer when no replacement supplier is found. */
export function noReplacementCredit(lineValue, cfg) {
  return round2(Math.min(cfg.penaltyCapPerOrder, lineValue * cfg.noReplacementCreditRate));
}

/**
 * Settlement of one assignment at buyer confirmation.
 * All prices are per kg.
 * @param {object} p
 * @param {number} p.heldKg          kg prepaid by the buyer for this assignment
 * @param {number} p.acceptedKg      kg the buyer accepted
 * @param {number} p.lineFarmerPrice farmer price locked on the order line (buyer side)
 * @param {number} p.assignmentFarmerPrice price paid to this supplier (differs for replacements)
 * @param {number} p.transport       transport per kg locked on the line
 * @param {number} p.cut             late price cut (0–0.2)
 */
export function settle({ heldKg, acceptedKg, lineFarmerPrice, assignmentFarmerPrice, transport, cut }, cfg) {
  const lockedUnit = round2(lineFarmerPrice * (1 + cfg.commissionRate) + transport);
  const held = round2(heldKg * lockedUnit);
  const goods = round2(acceptedKg * lineFarmerPrice * (1 - cut));
  const commission = round2(goods * cfg.commissionRate);
  const transportTotal = round2(acceptedKg * transport);
  const buyerDue = round2(goods + commission + transportTotal);
  const refund = round2(held - buyerDue);
  const farmerPay = round2(acceptedKg * assignmentFarmerPrice * (1 - cut));
  // Positive gap: replacement supplier costs more than the buyer's locked price -> reserve pays.
  const gap = round2(farmerPay - goods);
  const reserveContribution = round2(buyerDue * cfg.reserveRate);
  const paymentFee = round2(buyerDue * cfg.paymentFeeRate);
  return { held, buyerDue, refund, farmerPay, commission, transport: transportTotal, gap, reserveContribution, paymentFee };
}
