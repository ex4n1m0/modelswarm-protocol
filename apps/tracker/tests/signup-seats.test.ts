// ADR-053 (2026-12-28): the landing's sign-up seats line — what it may say,
// and only then. The island renders nothing until an answer arrives; this
// pins the words it puts up once one did.

import { describe, expect, it } from "vitest";
import { seatsLine } from "@/lib/signup-seats";

describe("the sign-up seats line", () => {
  it("says nothing when sign-up is closed, or the numbers cannot make a sentence", () => {
    expect(seatsLine(false, 9, 10)).toBeNull();
    expect(seatsLine(true, 9, 0)).toBeNull();
    expect(seatsLine(true, -1, 10)).toBeNull();
  });

  it("says how many of the first accounts are open — and that after them it is by invitation", () => {
    expect(seatsLine(true, 9, 10)).toEqual({
      lead: "9 of the first 10 accounts are open.",
      rest: "After that, sign-up is by invitation.",
    });
    // The last open seat reads as one seat, not one accounts.
    expect(seatsLine(true, 1, 10)).toEqual({
      lead: "1 of the first 10 accounts is open.",
      rest: "After that, sign-up is by invitation.",
    });
  });

  it("says the first accounts are taken — by invitation only from there", () => {
    expect(seatsLine(true, 0, 10)).toEqual({
      lead: "The first 10 accounts are taken.",
      rest: "Sign-up is by invitation only.",
    });
    expect(seatsLine(true, 0, 1)).toEqual({
      lead: "The first 1 account is taken.",
      rest: "Sign-up is by invitation only.",
    });
  });
});
