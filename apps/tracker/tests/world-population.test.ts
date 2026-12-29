// 2026-12-30: the landing's world population counter — what it may claim,
// and only from an answer that can make it. The API's answer is untrusted
// data, so the parser is pinned here against every shape it must refuse.

import { describe, expect, it } from "vitest";
import { worldRate } from "@/lib/world-population";

const answer = (rows: unknown[]) => [{ page: 1, pages: 1, per_page: 5, total: 5 }, rows];

const row = (date: string, value: number) => ({ indicator: {}, country: {}, date, value });

describe("the world population parser", () => {
  it("takes the two latest usable figures, latest first, whatever the order", () => {
    const rate = worldRate(answer([row("2023", 8064119179), row("2024", 8142081411), row("2021", 7919937187)]));
    expect(rate).not.toBeNull();
    if (rate === null || "still" in rate) throw new Error("expected a rate");
    expect(rate.latest).toBe(8142081411);
    expect(rate.startMs).toBe(Date.UTC(2024, 6, 1));
    expect(rate.perMs).toBe((8142081411 - 8064119179) / (Date.UTC(2024, 6, 1) - Date.UTC(2023, 6, 1)));
  });

  it("shows one usable figure still — there is nothing to move it", () => {
    expect(worldRate(answer([row("2023", 8064119179)]))).toEqual({ still: 8064119179 });
    // A flat pair cannot make a rate either.
    expect(worldRate(answer([row("2024", 8142081411), row("2023", 8142081411)]))).toEqual({ still: 8142081411 });
  });

  it("claims nothing from an answer that is not one", () => {
    expect(worldRate(null)).toBeNull();
    expect(worldRate({})).toBeNull();
    expect(worldRate(answer([]))).toBeNull();
    expect(worldRate(answer([{ date: "2024", value: null }, { date: "2023", value: null }]))).toBeNull();
    expect(worldRate(answer([{ date: "2024", value: -3 }]))).toBeNull();
    expect(worldRate(answer([{ date: "2024", value: "8142081411" }]))).toBeNull();
    expect(worldRate(answer([{ date: "20xx", value: 8142081411 }]))).toBeNull();
    expect(worldRate(answer([{ date: "2024", value: Infinity }]))).toBeNull();
    // A year no World Bank figure has, and a rate no population could have.
    expect(worldRate(answer([{ date: "1899", value: 8142081411 }]))).toBeNull();
    expect(worldRate(answer([row("2024", 8e12), row("2023", 1)]))).toEqual({ still: 8e12 });
  });
});
