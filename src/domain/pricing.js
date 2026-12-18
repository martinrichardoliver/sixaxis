// Algorithm 1: universal pricing (daily reference price).
//
//   P_ref = 0.5 × P_market + 0.3 × P_platform + 0.2 × P_ask
//   adjusted by up to ±10% when supply and demand are out of balance.
//   Buyer price = P_ref + transport per kg + commission (15% of P_ref).

import { clamp, round2, median, weightedAverage } from './util.js';

/**
 * @param {object} p
 * @param {number|null} p.pMarket   public wholesale price (DA monitoring etc.)
 * @param {number|null} p.pPlatform 7-day weighted average of completed platform orders
 * @param {number|null} p.pAsk      median supplier asking price today
 * @param {number} p.supplyKg       kg listed and still available
 * @param {number} p.demandKg       kg ordered for upcoming delivery dates
 * When a component is missing, the remaining weights are re-normalised.
 */
export function referencePrice({ pMarket, pPlatform, pAsk, supplyKg = 0, demandKg = 0 }, cfg) {
  const parts = [
    ['market', pMarket],
    ['platform', pPlatform],
    ['ask', pAsk],
  ].filter(([, v]) => v != null && v > 0);
  if (!parts.length) return null;

  const wsum = parts.reduce((s, [k]) => s + cfg.pricingWeights[k], 0);
  const base = parts.reduce((s, [k, v]) => s + cfg.pricingWeights[k] * v, 0) / wsum;

  // Imbalance in [-1, 1]: +1 = demand only, -1 = supply only.
  let adjustment = 0;
  const bigger = Math.max(supplyKg, demandKg);
  if (bigger > 0) {
    const imbalance = (demandKg - supplyKg) / bigger;
    adjustment = clamp(imbalance * cfg.maxImbalanceAdj, -cfg.maxImbalanceAdj, cfg.maxImbalanceAdj);
  }
  return { base: round2(base), adjustment: round2(adjustment * 10000) / 10000, pRef: round2(base * (1 + adjustment)) };
}

/** P_platform: quantity-weighted average farmer price of completed orders in the window. */
export function platformPrice(completedLines) {
  const avg = weightedAverage(completedLines.map((l) => ({ value: l.price, weight: l.qtyKg })));
  return avg == null ? null : round2(avg);
}

export const askPrice = (asks) => {
  const m = median(asks);
  return m == null ? null : round2(m);
};

/** Price breakdown per kg for a given reference price. */
export function buyerUnitPrice(pRef, cfg) {
  const farmer = round2(pRef);
  const transport = round2(cfg.transportPerKg);
  const commission = round2(farmer * cfg.commissionRate);
  return { farmer, transport, commission, buyer: round2(farmer + transport + commission) };
}
