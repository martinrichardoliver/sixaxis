// Default platform parameters. Every value comes from the business plan
// (Farm-to-Market-Summary.md). Values marked "PoC assumption" are not in the
// plan and were chosen to make the system work end to end.
// Admins can override any key at runtime (stored in the `settings` table).

export const DEFAULTS = Object.freeze({
  // Commission and fees
  commissionRate: 0.15,          // 15% default commission, added to the buyer price
  transportPerKg: 5,             // ₱ per kg, pilot corridor (placeholder)
  paymentFeeRate: 0.02,          // ~2% payment processing
  reserveRate: 0.01,             // 1% of order value into the penalty / price-gap reserve

  // Universal pricing: P_ref = 0.5 P_market + 0.3 P_platform + 0.2 P_ask
  pricingWeights: { market: 0.5, platform: 0.3, ask: 0.2 },
  maxImbalanceAdj: 0.10,         // up to ±10% for supply/demand imbalance
  platformWindowDays: 7,         // P_platform = 7-day weighted average
  maxAskOverRef: 0.10,           // PoC assumption: asks >10% above P_ref are not matched

  // Matching: S = 0.35 Price + 0.25 Distance + 0.25 Reliability + 0.15 Capacity
  matchWeights: { price: 0.35, distance: 0.25, reliability: 0.25, capacity: 0.15 },
  newSupplierShare: 0.10,        // PoC assumption: 10% of each line reserved for a New supplier
  defaultNewReliability: 0.7,    // PoC assumption: reliability used for New suppliers

  // Supplier rating: on-time 50%, quantity 25%, quality 25%, rolling 90 days
  ratingWeights: { onTime: 0.5, quantity: 0.25, quality: 0.25 },
  ratingWindowDays: 90,
  newSupplierMinJobs: 5,         // PoC assumption: fewer completed jobs = "New" tier
  goldThreshold: 0.9,            // PoC assumption: score >= 0.9 = Gold

  // Late delivery
  lateCutPerDay: 0.05,           // price drops 5% a day
  lateCutCap: 0.20,              // capped at 20%
  noReplacementCreditRate: 0.10, // buyer gets 10% credit when no replacement is found
  penaltyCapPerOrder: 2000,      // PoC assumption: cap per order (₱)

  // Haggle (Release 2)
  haggleFloorPctOfRef: 0.80,     // offers can't go below 80% of P_ref
  haggleRoundsBeforeHalfway: 2,  // "meet halfway" unlocks after two offers

  // Logistics: fixed trips 3 times a week, orders close the day before
  tripWeekdays: [1, 3, 5],       // Mon, Wed, Fri (PoC assumption)
  contractedTripCapacityKg: 3000,

  // Growth
  referralCredit: 200,           // ₱200 credit ...
  referralOrders: 3,             // ... for each referred buyer who completes 3 orders

  // Feature flags
  release2: true,                // haggle system + pasabuy driver network
});
