// Small pure helpers shared by the domain modules.

export const round2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100 + 0; // + 0 turns -0 into 0
export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

export function median(values) {
  const v = values.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

/** Weighted average of [{ value, weight }]; null when total weight is 0. */
export function weightedAverage(pairs) {
  let num = 0, den = 0;
  for (const { value, weight } of pairs) {
    if (value == null || !(weight > 0)) continue;
    num += value * weight;
    den += weight;
  }
  return den > 0 ? num / den : null;
}

/** Great-circle distance in km. */
export function haversineKm(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// ---- Dates (YYYY-MM-DD strings, UTC-based to avoid timezone drift) ----

const toDate = (s) => new Date(`${s}T00:00:00Z`);
const fmt = (d) => d.toISOString().slice(0, 10);

export const addDays = (s, n) => { const d = toDate(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); };
export const diffDays = (later, earlier) => Math.round((toDate(later) - toDate(earlier)) / 86400000);
export const weekday = (s) => toDate(s).getUTCDay(); // 0 = Sunday

/** First trip day on or after `from`. */
export function nextTripDay(from, tripWeekdays) {
  for (let i = 0; i < 7; i++) {
    const d = addDays(from, i);
    if (tripWeekdays.includes(weekday(d))) return d;
  }
  throw new Error('tripWeekdays is empty');
}
