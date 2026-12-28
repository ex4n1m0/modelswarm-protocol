// The account password rule — what a password must be when an account's
// password is SET (sign-up, the admin reset). Owner directive 2026-12-20:
// "make sure that [the account] is well secured, perhaps a strong password
// requirement". It counts double here: the password also derives the key of
// the account's end-to-end encrypted chat, so a guessable password is a
// guessable chat.
//
// The rule is a GUESSABILITY check — zxcvbn, Dropbox's estimator, with its
// dictionaries and its pattern matching — not a composition rule. Nothing
// here asks for a digit, a symbol or an upper-case letter: composition rules
// push people towards exactly the "Word2024!" shape a guesser tries first,
// and they refuse the passphrases that are hardest to guess (NIST SP
// 800-63B advises against them). What the estimator cannot see is added by
// hand: a length floor, and the account's own user name.
//
// The check runs on the SERVER only. The desktop app's card states the rule
// (PASSWORD_RULE_TEXT) and shows the sentence the server answers; it does
// not carry the estimator. The website states the rule too and runs this
// module before it sends a sign-up — loaded on demand (it is about 800 KB
// of script), never with the page.
//
// Never applied to sign-in: an account made before this rule keeps its
// password, and every candidate password must reach verification — one 401
// for a wrong user name and a wrong password alike.

import * as zxcvbnModule from "zxcvbn";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "./password-rule-text";

// The rule's words and bounds live in ./password-rule-text (no estimator):
// re-exported here so every importer of the rule keeps one name.
export { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, PASSWORD_RULE_TEXT } from "./password-rule-text";

// What is wrong, one sentence each (a form shows it as it is).
const TOO_SHORT = `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
const TOO_LONG = `Use at most ${PASSWORD_MAX_LENGTH} characters.`;
const HAS_USER_NAME = "It must not contain your user name.";
const EASY_TO_GUESS = "That password is easy to guess. Use three or four unrelated words, or a long random one.";

// zxcvbn ships as CommonJS (`module.exports = zxcvbn`) with no bundled
// types — hence @types/zxcvbn. Its types describe that one shape, so the
// namespace import reads as { default } and is not callable as typed; at
// run time a bundler hands the function over as the module's default
// export, an older loader as the module itself. Both are taken, and the
// one cast says so.
const zxcvbn = ((zxcvbnModule as { default?: unknown }).default ?? zxcvbnModule) as (
  password: string,
) => { score: number };

/** The most code points the estimator scores — the first ones. Its cost
 *  grows far faster than the length: measured 2026-12-20, a crafted
 *  16-character password took about 100 ms, 24 about 240 ms, 128 about
 *  8.6 s and one of 128 with emoji 29.5 s — and on the server it runs for
 *  anyone who posts a sign-up, with nothing else to do on that thread. A
 *  long tail behind a weak beginning is no strength: the beginning is
 *  what a guesser finds first. */
export const SCORED_MAX_CODE_POINTS = 24;

/** What the estimator is given: the password, or its first characters. */
function scoredPart(password: string): string {
  return Array.from(password).slice(0, SCORED_MAX_CODE_POINTS).join("");
}

/** `text` with every run of one character cut to two ("caaar" is "caar").
 *  The estimator is generous towards repeated filler, which costs a
 *  guesser nothing: measured 2026-12-20, "January2026!" (2 of 4) was rated
 *  4 with twelve "a" after it. The password is therefore scored a second
 *  time without the filler, and the lower score is its own. */
function withoutFiller(text: string): string {
  let cut = "";
  for (const character of text) {
    if (!cut.endsWith(character.repeat(2))) cut += character;
  }
  return cut;
}

/** The estimator's score, 0 to 4, for the part of the password that is
 *  scored — once, or twice when there is repeated filler to look through. */
function scored(password: string): number {
  const part = scoredPart(password);
  const lean = withoutFiller(part);
  const score = zxcvbn(part).score;
  return lean === part ? score : Math.min(score, zxcvbn(lean).score);
}

/** The forms of the user name a password may not contain, lower-case: the
 *  trimmed name, the same with everything that is not a letter or a digit
 *  taken out ("igor.c" is also "igorc"), the name turned around as it is
 *  written ("c.rogi"), and that stripped one written backwards ("crogi") —
 *  a person's own name turned around is still their name. A form under
 *  three characters matches too much to be worth refusing: it is left out. */
function userNameForms(userName: string): string[] {
  const name = userName.trim().toLowerCase();
  const stripped = name.replace(/[^\p{L}\p{Nd}]/gu, "");
  const turned = Array.from(name).reverse().join("");
  const strippedTurned = Array.from(stripped).reverse().join("");
  const forms: string[] = [];
  for (const form of [name, stripped, turned, strippedTurned]) {
    if (Array.from(form).length >= 3 && !forms.includes(form)) forms.push(form);
  }
  return forms;
}

/** Why `password` cannot be set as the password of the account `userName`:
 *  ONE short sentence, or null when it can. In this order: under 12
 *  characters, over 128, it carries the user name, it is easy to guess (the
 *  estimator's score under 4, its top score, for its first
 *  `SCORED_MAX_CODE_POINTS` characters). `userName` is the account's user
 *  name as typed (trimmed here); where no user name is known, pass "".
 *  Total: no input throws. The sentence never repeats the password or the
 *  user name. */
export function passwordProblem(password: string, userName: string): string | null {
  // Characters are code points: an emoji or a letter outside the Basic
  // Multilingual Plane is one, not two.
  const length = Array.from(password).length;
  if (length < PASSWORD_MIN_LENGTH) return TOO_SHORT;
  if (length > PASSWORD_MAX_LENGTH) return TOO_LONG;

  const lower = password.toLowerCase();
  if (userNameForms(userName).some((form) => lower.includes(form))) return HAS_USER_NAME;

  // The estimator scores 0 to 4; under 4 it puts a password within reach
  // of an offline attack on a slow hash — which is what a chat key derived
  // from this password would face.
  if (scored(password) < 4) return EASY_TO_GUESS;

  return null;
}
