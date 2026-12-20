// The account password rule (lib/password-policy.ts), table-driven — and
// against the REAL estimator: zxcvbn itself runs here, nothing is mocked.
// Every score noted beside a password was measured with the package (4.4.2).
// The rule lives on the server only: the desktop app's card states it and
// shows the server's sentence, so this is the one table.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_RULE_TEXT,
  SCORED_MAX_CODE_POINTS,
  passwordProblem,
} from "@/lib/password-policy";
import { ACCOUNT_PASSWORD_WIRE_MAX_UNITS } from "@/lib/schemas";

// The rule's sentences, exactly as a form shows them.
const SHORT = "Use at least 12 characters.";
const LONG = "Use at most 128 characters.";
const USER_NAME = "It must not contain your user name.";
const GUESSABLE =
  "That password is easy to guess. Use three or four unrelated words, or a long random one.";

/** [password, the estimator's score] — under its top score of 4. */
const GUESSABLE_PASSWORDS: Array<[string, number]> = [
  ["Password123456", 1],
  ["P@ssw0rd12345", 1],
  ["passwordpassword", 0],
  ["qwertyuiopasd", 1],
  ["123456789012", 1],
  ["aaaaaaaaaaaaaaaa", 0],
  ["abc123456789", 1],
  ["iloveyou12345", 1],
  ["Admin1234567", 1],
  ["Welcome2024!!", 3],
  ["correct-horse", 3],
  ["LetMeIn123456!", 3],
  ["January2026!", 2],
  ["hunter2hunter2hunter2", 1],
  // A trailing space does not help: whitespace is just a character.
  ["password1234! ", 2],
];

/** [password, the estimator's score] — at its top score. */
const UNGUESSABLE_PASSWORDS: Array<[string, number]> = [
  ["correct horse battery staple", 4],
  ["Purple-Tiger-42!", 4],
  ["coffee-and-croissants", 4],
  ["My-Dog-Rex-2011", 4],
  ["Rainy-Days-In-Lisbon", 4],
  ["cactus-umbrella-velvet", 4],
  ["Strawberry!Tango#Foxtrot", 4],
  ["mV7#qL2!zX9$pW4k", 4],
  ["Xk9#mQ2vL7p!", 4],
];

describe("password rule", () => {
  it("states its bounds and the whole rule in one sentence", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(12);
    expect(PASSWORD_MAX_LENGTH).toBe(128);
    expect(PASSWORD_RULE_TEXT).toBe(
      "At least 12 characters, and not your user name — three or four unrelated words, or a long random one.",
    );
  });

  it("refuses a password the estimator rates under its top score: a known word with a number, a pattern, a year, a short random-looking one", () => {
    for (const [password, score] of GUESSABLE_PASSWORDS) {
      expect(passwordProblem(password, ""), `${password} (zxcvbn ${score})`).toBe(GUESSABLE);
    }
  });

  it("accepts a password the estimator rates at its top score: unrelated words, and a long random one", () => {
    for (const [password, score] of UNGUESSABLE_PASSWORDS) {
      expect(passwordProblem(password, ""), `${password} (zxcvbn ${score})`).toBeNull();
    }
  });

  it("is no composition rule: a passphrase with no digit and no symbol passes, and so do non-English letters and emoji", () => {
    for (const password of ["correct horse battery staple", "Пароль-2024-надёжный", "Emoji😀Pass123"]) {
      expect(passwordProblem(password, ""), password).toBeNull();
    }
  });

  it("refuses a password that carries the user name, whatever the case — and the name with its non-alphanumerics taken out", () => {
    // [user name, password, what the rule answers]
    const table: Array<[string, string, string | null]> = [
      ["Zrtz3080", "Zrtz3080-coffee-rain", USER_NAME],
      ["Zrtz3080", "zrtz3080-coffee-rain", USER_NAME],
      ["Zrtz3080", "coffee-rain-tiger-mountain", null],
      // "igor.c" is also "igorc".
      ["igor.c", "IgorC-mountain-river", USER_NAME],
      // … and "alice" written backwards is still "alice" (a security review
      // finding: reversed forms were not caught).
      ["alice", "Ecila-mountain-river", USER_NAME],
      ["alice", "ecila2024!Tiger", USER_NAME],
      ["alice", "special-mountain-river", null],
      // The name turned around as it is written is still the name, and so is
      // its stripped form turned around ("igor.c" → "c.rogi", "crogi").
      ["igor.c", "c.rogi-mountain-river", USER_NAME],
      ["igor.c", "Crogi-mountain-river", USER_NAME],
      // The user name is compared trimmed.
      ["  Zrtz3080 ", "zrtz3080-coffee-rain", USER_NAME],
      // The whole name still counts when its stripped form is too short.
      ["a.b", "a.b-mountain-river", USER_NAME],
      ["a.b", "ab-mountain-river", null],
      // A stripped form under three characters is skipped: the check accepts.
      ["ab", "ab-mountain-river-delta", null],
      // No user name at all: nothing is compared.
      ["", "alice-mountain-river", null],
      ["   ", "alice-mountain-river", null],
    ];
    for (const [userName, password, answer] of table) {
      expect(passwordProblem(password, userName), `${password} / ${userName}`).toBe(answer);
    }
  });

  it("refuses under 12 characters whatever the estimator would say, counting characters as code points", () => {
    expect(passwordProblem("short", "")).toBe(SHORT);
    expect(passwordProblem("", "")).toBe(SHORT);
    expect(passwordProblem("mV7#qL2!zX9", "")).toBe(SHORT);
    // 11 code points in 19 UTF-16 units.
    expect(passwordProblem("Ab3" + "😀".repeat(8), "")).toBe(SHORT);
    // The floor itself: 12 characters pass it.
    expect(passwordProblem("Xk9#mQ2vL7p!", "")).toBeNull();
  });

  it("refuses over 128 characters; 128 pass", () => {
    const full = "correct horse battery staple".repeat(4) + " purple tiger xy";
    expect(Array.from(full).length).toBe(128);
    expect(passwordProblem(full, "")).toBeNull();
    expect(passwordProblem(full + "!", "")).toBe(LONG);
  });

  it("asks in its order: the length, then the user name, then the estimator", () => {
    // Under 12 characters and a known password: the length is what it says.
    expect(passwordProblem("password123", "alice")).toBe(SHORT);
    // Carrying the user name AND easy to guess (zxcvbn 2): the user name.
    expect(passwordProblem("alice-alice-alice", "alice")).toBe(USER_NAME);
    // Over 128 characters and a repeat pattern (zxcvbn 1): the length.
    expect(passwordProblem("Ab3!".repeat(32) + "x", "")).toBe(LONG);
  });

  it("never throws, and always answers: empty, lone surrogates, combining marks, control characters, astral-plane characters", () => {
    const sentences = [SHORT, LONG, USER_NAME, GUESSABLE];
    // [password, user name]
    const odd: Array<[string, string]> = [
      ["", ""],
      ["", "alice"],
      ["alice", ""],
      ["\uD800", "\uD800"],
      ["Ab3!\uD800678901", "\uD800A"],
      ["\u0301".repeat(12), "\u0301\u0301\u0301"],
      ["e\u0301e\u0301e\u0301e\u0301e\u0301", "alice"],
      ["😀".repeat(12), "😀😀😀"],
      ["😀".repeat(129), "😀"],
      ["\u0000".repeat(12), "\u0000"],
      ["Ab3!\t\n 678901", " \t\n"],
      ["Ab3!".repeat(65), ""],
      ["x".repeat(256), ""],
      ["Str0ng-enough-Pass!", "  "],
      ["Str0ng-enough-Pass!", "\uD800"],
    ];
    for (const [password, userName] of odd) {
      // A throw fails the test; the answer is one of the sentences, or
      // acceptance — never anything else.
      const answer = passwordProblem(password, userName);
      const said = JSON.stringify([password, userName]);
      expect(answer === null || sentences.includes(answer), said).toBe(true);
    }
  });

  it("stays out of the schemas: the wire cap is a constant there, equal to this bound", () => {
    // lib/schemas.ts is loaded by every route that takes a body. Importing
    // this module there would load the estimator (about 800 KB of script)
    // into all of them, so the cap is spelled out there and only held equal
    // to PASSWORD_MAX_LENGTH here (a comment may name this module; an
    // import may not).
    const here = dirname(fileURLToPath(import.meta.url));
    const schemas = readFileSync(join(here, "..", "lib", "schemas.ts"), "utf8");
    expect(schemas).not.toMatch(/from\s+"@\/lib\/password-policy"/);
    expect(ACCOUNT_PASSWORD_WIRE_MAX_UNITS).toBe(PASSWORD_MAX_LENGTH * 2);
  });

  it("scores the first characters only: a weak beginning is not rescued by a long tail, and a strong one needs none", () => {
    // Why there is a bound: the estimator's cost grows far faster than the
    // length. Measured 2026-12-20 on the dev machine: a crafted 16-character
    // password took about 100 ms, 24 about 240 ms, 128 about 8.6 s, and a
    // 128-character one with emoji 29.5 s — per request, on the server.
    expect(SCORED_MAX_CODE_POINTS).toBe(24);
    // A weak password with a run of one character after it is still that
    // password: the estimator alone rated these 4 (the filler padded them),
    // the rule sees through the filler.
    for (const padded of [
      "January2026!" + "a".repeat(116),
      "LetMeIn123456!" + "a".repeat(114),
      "Password123456" + "a".repeat(114),
      "iloveyou2024" + "a".repeat(116),
    ]) {
      expect(passwordProblem(padded, ""), padded.slice(0, 24)).toBe(GUESSABLE);
    }
    // A strong beginning is a strong password, however long the tail.
    expect(passwordProblem("Xk9#mQ2vL7p!" + "a".repeat(100), "")).toBeNull();
    expect(passwordProblem("correct horse battery st" + " x".repeat(52), "")).toBeNull();
    // Three of a letter inside a passphrase of unrelated words cost nothing
    // there: it is still the passphrase.
    expect(passwordProblem("Brrr-Cold-Winter-Nights", "")).toBeNull();
    expect(passwordProblem("Gooo-Duck-Rabbit-42", "")).toBeNull();
  });

  it("never repeats the password or the user name in its sentence", () => {
    // The user names are never empty: every string "contains" the empty one.
    const refused: Array<[string, string]> = [
      ["Alice-2024!-Zebra", "alice"],
      ["IgorC-mountain-river", "igor.c"],
      ["Zrtz3080-coffee-rain", "Zrtz3080"],
      ["Password123456", "xq7"],
      ["January2026!", "xq7"],
    ];
    for (const [password, userName] of refused) {
      const sentence = passwordProblem(password, userName);
      expect(sentence, password).not.toBeNull();
      expect(sentence).not.toContain(password.toLowerCase());
      expect(sentence).not.toContain(userName.trim().toLowerCase());
    }
  });
});
