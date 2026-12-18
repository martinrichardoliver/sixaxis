// Algorithm 2: supplier–buyer matching.
//
//   S = 0.35 × Price + 0.25 × Distance + 0.25 × Reliability + 0.15 × Capacity
//   Each factor scaled to 0–1. Large orders are split across suppliers.
//   A small share of each line is reserved for New suppliers so they can build a rating.

import { round2 } from './util.js';

/** Min-max scale where lower raw value is better; all-equal gives 1. */
function invScale(value, min, max) {
  return max === min ? 1 : (max - value) / (max - min);
}

/**
 * @param {Array<{listingId, supplierId, ask, distanceKm, reliability, available, isNew}>} candidates
 * @param {number} qtyNeeded kg
 * @returns candidates with `factors` and `score`, sorted best first
 */
export function scoreCandidates(candidates, qtyNeeded, cfg) {
  if (!candidates.length) return [];
  const asks = candidates.map((c) => c.ask);
  const dists = candidates.map((c) => c.distanceKm);
  const [aMin, aMax] = [Math.min(...asks), Math.max(...asks)];
  const [dMin, dMax] = [Math.min(...dists), Math.max(...dists)];
  const w = cfg.matchWeights;

  return candidates
    .map((c) => {
      const factors = {
        price: invScale(c.ask, aMin, aMax),
        distance: invScale(c.distanceKm, dMin, dMax),
        reliability: c.reliability,
        capacity: Math.min(1, c.available / qtyNeeded),
      };
      const score = w.price * factors.price + w.distance * factors.distance
        + w.reliability * factors.reliability + w.capacity * factors.capacity;
      return { ...c, factors, score: Math.round(score * 1000) / 1000 };
    })
    .sort((a, b) => b.score - a.score || a.listingId - b.listingId);
}

/**
 * Split `qtyNeeded` across candidates, best score first, after giving the
 * best New supplier up to `newSupplierShare` of the line.
 * @returns {{ allocations: Array<candidate & {qty}>, unfilled: number, ranked }}
 */
export function allocate(candidates, qtyNeeded, cfg) {
  const ranked = scoreCandidates(candidates, qtyNeeded, cfg);
  const left = new Map(ranked.map((c) => [c.listingId, c.available]));
  const taken = new Map();
  let remaining = qtyNeeded;

  const take = (c, qty) => {
    const q = round2(Math.min(qty, left.get(c.listingId), remaining));
    if (q <= 0) return;
    left.set(c.listingId, round2(left.get(c.listingId) - q));
    taken.set(c.listingId, round2((taken.get(c.listingId) || 0) + q));
    remaining = round2(remaining - q);
  };

  const reserve = Math.floor(qtyNeeded * cfg.newSupplierShare);
  const newbie = ranked.find((c) => c.isNew);
  if (reserve >= 1 && newbie && ranked.length > 1) take(newbie, reserve);

  for (const c of ranked) {
    if (remaining <= 0) break;
    take(c, remaining);
  }

  const allocations = ranked
    .filter((c) => taken.has(c.listingId))
    .map((c) => ({ ...c, qty: taken.get(c.listingId) }));
  return { allocations, unfilled: Math.max(0, remaining), ranked };
}
