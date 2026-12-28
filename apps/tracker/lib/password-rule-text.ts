// The account password rule's words and bounds — nothing else. A tiny
// module with no estimator, so a page can show the rule (and a sign-up form
// can bound its field) without loading zxcvbn, about 800 KB of script:
// lib/password-policy.ts re-exports these and adds the guessability check.

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

/** The rule in one sentence, for a form hint. */
export const PASSWORD_RULE_TEXT = `At least ${PASSWORD_MIN_LENGTH} characters, and not your user name — three or four unrelated words, or a long random one.`;
