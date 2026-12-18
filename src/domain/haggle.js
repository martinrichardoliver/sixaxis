// Algorithm 5: haggle (Release 2).
// Hidden floor (supplier) and ceiling (buyer). After two offers either side can
// choose "meet halfway" (midpoint of the last two offers). Offers can't go below
// 80% of P_ref. Prices are farmer prices per kg (before transport and commission).

import { round2 } from './util.js';

export function minOffer(pRef, cfg) {
  return round2(pRef * cfg.haggleFloorPctOfRef);
}

/**
 * Validates a new offer and decides whether it is auto-accepted against the
 * other side's hidden limit.
 * @param {{ side: 'buyer'|'supplier', price, pRef, supplierFloor, buyerCeiling, offers }} p
 * @returns {{ ok: boolean, error?: string, accepted?: boolean, price?: number }}
 */
export function evaluateOffer({ side, price, pRef, supplierFloor, buyerCeiling, offers }, cfg) {
  if (!(price > 0)) return { ok: false, error: 'Price must be positive' };
  const floor = minOffer(pRef, cfg);
  if (price < floor) return { ok: false, error: `Offers can't go below 80% of the reference price (₱${floor}/kg)` };
  const last = offers[offers.length - 1];
  if (last && last.side === side) return { ok: false, error: 'Wait for the other side to respond' };

  if (side === 'buyer' && supplierFloor != null && price >= supplierFloor) return { ok: true, accepted: true, price: round2(price) };
  if (side === 'supplier' && buyerCeiling != null && price <= buyerCeiling) return { ok: true, accepted: true, price: round2(price) };
  return { ok: true, accepted: false, price: round2(price) };
}

export function canMeetHalfway(offers, cfg) {
  return offers.length >= cfg.haggleRoundsBeforeHalfway
    && new Set(offers.slice(-2).map((o) => o.side)).size === 2;
}

export function meetHalfwayPrice(offers) {
  const [a, b] = offers.slice(-2);
  return round2((a.price + b.price) / 2);
}
