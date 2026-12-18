// Algorithm 3: supplier rating.
// On-time 50%, quantity 25%, quality 25%, over a rolling 90 days, with Gold/Silver/New tiers.

import { diffDays } from './util.js';

/**
 * Scores one finished assignment.
 * A failed or replaced assignment scores 0 on every factor.
 * @param {{status, dueDate, deliveredOn, qtyKg, deliveredKg, acceptedKg}} a
 */
export function assignmentScores(a) {
  if (a.status === 'failed' || a.status === 'replaced') return { onTime: 0, quantity: 0, quality: 0 };
  const onTime = a.deliveredOn && diffDays(a.deliveredOn, a.dueDate) <= 0 ? 1 : 0;
  const quantity = a.qtyKg > 0 ? Math.min(1, (a.deliveredKg || 0) / a.qtyKg) : 0;
  const quality = a.deliveredKg > 0 ? Math.min(1, (a.acceptedKg || 0) / a.deliveredKg) : 0;
  return { onTime, quantity, quality };
}

/**
 * @param {Array} finished assignments with status confirmed | failed | replaced
 * @param {string} today YYYY-MM-DD
 */
export function supplierRating(finished, today, cfg) {
  const recent = finished.filter((a) => {
    const d = a.deliveredOn || a.closedOn || a.dueDate;
    return diffDays(today, d) <= cfg.ratingWindowDays;
  });
  const jobs = recent.length;
  if (!jobs) return { jobs: 0, score: null, onTime: null, quantity: null, quality: null, tier: 'New' };

  const sum = { onTime: 0, quantity: 0, quality: 0 };
  for (const a of recent) {
    const s = assignmentScores(a);
    sum.onTime += s.onTime; sum.quantity += s.quantity; sum.quality += s.quality;
  }
  const avg = { onTime: sum.onTime / jobs, quantity: sum.quantity / jobs, quality: sum.quality / jobs };
  const w = cfg.ratingWeights;
  const score = w.onTime * avg.onTime + w.quantity * avg.quantity + w.quality * avg.quality;
  const r3 = (x) => Math.round(x * 1000) / 1000;
  let tier = 'Silver';
  if (jobs < cfg.newSupplierMinJobs) tier = 'New';
  else if (score >= cfg.goldThreshold) tier = 'Gold';
  return { jobs, score: r3(score), onTime: r3(avg.onTime), quantity: r3(avg.quantity), quality: r3(avg.quality), tier };
}

/** Reliability factor fed into matching. */
export function reliabilityFor(rating, cfg) {
  return rating.tier === 'New' || rating.score == null ? cfg.defaultNewReliability : rating.score;
}
