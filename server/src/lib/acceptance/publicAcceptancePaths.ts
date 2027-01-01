/**
 * URL shapes of the public, session-less checkout acceptance page (plan 2026-11-09-asset-checkout-parity, S33).
 *
 * Public by exact shape, not by prefix: a 43-char base64url token (ACCEPTANCE_TOKEN_LENGTH in
 * @alga-psa/db's acceptance engine; middleware is Edge so it cannot import the Node service) and
 * nothing after it except, for the API, the fixed `/decision` leaf. Pure and Edge-safe.
 *
 * Group 1 of each pattern is the token.
 */
export const PUBLIC_ACCEPTANCE_TOKEN_LENGTH = 43;
export const PUBLIC_ACCEPTANCE_PAGE_PATTERN = /^\/accept\/([A-Za-z0-9_-]{43})$/;
export const PUBLIC_ACCEPTANCE_DECISION_PATTERN = /^\/api\/accept\/([A-Za-z0-9_-]{43})\/decision$/;

export const ACCEPTANCE_LINK_PATH_PREFIX = '/accept';
