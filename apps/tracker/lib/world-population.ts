// The landing's world population counter (the owner's order of 2026-12-30):
// the World Bank's mid-year estimate of the world population, shown moving
// at the pace its two latest annual figures imply. Pure and client-safe:
// the island (app/world-population.tsx) renders it, the tests pin it. The
// API's answer is untrusted data: nothing of it is used except what parses
// as sane annual figures, and nothing of it is ever written into the
// document except as a formatted number.

/** The API the counter reads — the World Bank's open data, CORS-open. */
export const WORLD_POPULATION_URL =
  "https://api.worldbank.org/v2/country/WLD/indicator/SP.POP.TOTL?format=json&per_page=5";

/** A rate from the two latest figures — the number at its moment, and how
 *  fast it moves (people per millisecond, from the figures themselves). */
export interface PopulationRate {
  latest: number;
  /** The mid-year moment (Unix ms) the latest figure is for. */
  startMs: number;
  perMs: number;
}

/** What the answer makes: a ticking rate, one still figure (nothing to
 *  move it), or null (nothing it can claim). */
export type WorldPopulation = PopulationRate | { still: number } | null;

/** A row the answer's shape and numbers make usable: a four-digit year and
 *  a positive finite value. Everything else is not a figure. */
interface Row {
  year: number;
  value: number;
}

/** Parse the answer into its usable figures, latest first — the API's own
 *  order is not trusted, only its rows. */
function usableRows(body: unknown): Row[] {
  if (!Array.isArray(body) || !Array.isArray(body[1])) return [];
  const rows: Row[] = [];
  for (const entry of body[1]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { value, date } = entry as { value?: unknown; date?: unknown };
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    if (typeof date !== "string" || !/^\d{4}$/.test(date)) continue;
    const year = Number(date);
    // The World Bank's own figures run from 1960; anything else is not one.
    if (year < 1950 || year > 2100) continue;
    rows.push({ year, value });
  }
  rows.sort((a, b) => b.year - a.year);
  return rows;
}

/** The mid-year moment of a figure's year: the estimates are mid-year
 *  counts, and the rate's denominator is the time between two of them. */
function midYear(year: number): number {
  return Date.UTC(year, 6, 1);
}

/** The counter's answer, or null when the answer cannot make one. */
export function worldRate(body: unknown): WorldPopulation {
  const [latest, prev] = usableRows(body);
  if (!latest) return null;
  // One figure cannot move; two must: a flat or falling pair cannot make a
  // rate, and neither can two rows of one year (a division by zero).
  const perMs =
    prev && latest.year > prev.year && latest.value > prev.value
      ? (latest.value - prev.value) / (midYear(latest.year) - midYear(prev.year))
      : 0;
  // Growth is about one person every half second: a rate outside that
  // order of magnitude is an answer playing tricks, not a figure.
  if (prev && perMs > 0 && perMs < 0.01) {
    return { latest: latest.value, startMs: midYear(latest.year), perMs };
  }
  return { still: latest.value };
}
