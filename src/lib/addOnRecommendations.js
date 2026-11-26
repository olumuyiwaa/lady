/**
 * "Customers also add..." for the booking form: ranks a service's extras for the
 * customer in front of the screen, from what past customers actually booked.
 *
 * Signals (all from the business's own recent bookings of the same service, no
 * personal data, only counts):
 *  - FEATURED  the business pinned it.
 *  - OFTEN_WITH  of the customers who picked an extra they already chose, this
 *                share also picked this one.
 *  - POPULAR   the share of all bookings of this service that include it.
 * Shares are only used with enough history to mean something (MIN_BOOKINGS /
 * MIN_BASE); a new business simply gets its pinned extras, then the rest in the
 * order it set. Already-chosen and hidden extras are never suggested.
 */
const MIN_BOOKINGS = 10; // bookings of the service before "popular" is meaningful
const MIN_BASE = 5; // bookings with the chosen extra before "often with" is meaningful
const MIN_PERCENT_SHOWN = 15; // below this a reason is noise
const FEATURED_BOOST = 0.25;
const PAIR_WEIGHT = 0.8;
const WINDOW_DAYS = 180;
const MAX_BOOKINGS_READ = 2000;

const idsOf = (snapshot) =>
  (Array.isArray(snapshot) ? snapshot : [])
    .map((a) => a && a.id)
    .filter(Boolean);

/**
 * Counts from past bookings' add-on snapshots: how many included each extra, and each pair.
 * @param {Array<{addOns: any}>} bookings
 * @returns {{ bookings: number, counts: Record<string, number>, pairs: Record<string, number> }}
 */
function tally(bookings) {
  const counts = {};
  const pairs = {};
  for (const b of bookings) {
    const ids = [...new Set(idsOf(b.addOns))];
    for (const id of ids) counts[id] = (counts[id] || 0) + 1;
    for (const a of ids) for (const c of ids) if (a !== c) pairs[`${a}|${c}`] = (pairs[`${a}|${c}`] || 0) + 1;
  }
  return { bookings: bookings.length, counts, pairs };
}

const percent = (n, d) => (d > 0 ? Math.round((n / d) * 100) : 0);

/**
 * @param {{ addOns: Array<{id,name,featured?,isActive?,sortOrder?}>, selectedIds?: string[], stats?: ReturnType<typeof tally>, limit?: number }} input
 * @returns {Array<{ addOnId: string, score: number, reasons: Array<{ code: 'FEATURED'|'OFTEN_WITH'|'POPULAR', percent?: number, withAddOnId?: string, withName?: string }> }>}
 */
function rankAddOns({ addOns, selectedIds = [], stats, limit = 3 }) {
  const selected = new Set(selectedIds);
  const byId = new Map(addOns.map((a) => [a.id, a]));
  const s = stats || { bookings: 0, counts: {}, pairs: {} };
  const out = [];

  for (const a of addOns) {
    if (a.isActive === false || selected.has(a.id)) continue;
    const reasons = [];
    let score = 0;

    if (a.featured) {
      score += FEATURED_BOOST;
      reasons.push({ code: 'FEATURED' });
    }

    let best = null; // strongest "often with" partner
    for (const sel of selected) {
      const base = s.counts[sel] || 0;
      if (base < MIN_BASE || !byId.has(sel)) continue;
      const pct = percent(s.pairs[`${sel}|${a.id}`] || 0, base);
      if (!best || pct > best.percent) best = { percent: pct, withAddOnId: sel, withName: byId.get(sel).name };
    }
    if (best && best.percent >= MIN_PERCENT_SHOWN) {
      score += PAIR_WEIGHT * (best.percent / 100);
      reasons.push({ code: 'OFTEN_WITH', ...best });
    }

    if (s.bookings >= MIN_BOOKINGS) {
      const pct = percent(s.counts[a.id] || 0, s.bookings);
      if (pct >= MIN_PERCENT_SHOWN) {
        score += pct / 100;
        reasons.push({ code: 'POPULAR', percent: pct });
      }
    }

    if (reasons.length) out.push({ addOnId: a.id, score: Math.round(score * 1000) / 1000, reasons });
  }

  out.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    const ax = byId.get(x.addOnId);
    const ay = byId.get(y.addOnId);
    return (ax.sortOrder || 0) - (ay.sortOrder || 0) || String(ax.name).localeCompare(String(ay.name));
  });
  return out.slice(0, Math.max(0, limit));
}

module.exports = { rankAddOns, tally, WINDOW_DAYS, MAX_BOOKINGS_READ, MIN_BOOKINGS, MIN_BASE, MIN_PERCENT_SHOWN };
