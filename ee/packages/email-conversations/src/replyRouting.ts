/**
 * Our reply routing in a file name, in its two forms: the reply token and our message address. The
 * token also matches with its colon replaced or encoded by a mail client, or with its hex cut short,
 * and the address matches without its domain.
 */
const REPLY_ADDRESS = /alga-tc1\.[0-9a-f-]*(?:(?:@|%40)[a-z0-9.-]*)?/gi;
const REPLY_TOKEN = /tc1(?:%3a|[^a-z0-9])?[0-9a-f]{16,}/gi;

/** Characters that never belong in a shown name. `jsonb` also rejects NUL and lone surrogates. */
const UNSHOWABLE = /[\p{Cc}\p{Surrogate}\u061C\u200B\u200E\u200F\u2028-\u202E\u2060\u2066-\u2069\uFEFF]/gu;

const MAX_NAME_LENGTH = 120;

function withoutReplyRouting(text: string): string {
  // Removing one match can join the halves of another.
  let value = text;
  for (let previous = ''; previous !== value;) {
    previous = value;
    value = value.replace(REPLY_ADDRESS, '').replace(REPLY_TOKEN, '');
  }
  return value;
}

export function fileNameCarriesReplyRouting(name: string): boolean {
  const shown = name.replace(UNSHOWABLE, '');
  return withoutReplyRouting(shown) !== shown;
}

/** The name a reader may be shown for a file a sender named, or '' when nothing usable is left. */
export function cleanReplyFileName(name: string): string {
  const shown = name.replace(UNSHOWABLE, '');
  const kept = withoutReplyRouting(shown);
  const cleaned = Array.from(kept.trim()).slice(0, MAX_NAME_LENGTH).join('').trim();
  // What routing leaves behind, such as `.eml`, is not a name.
  const stem = kept === shown ? cleaned : cleaned.replace(/\.[^.]*$/, '');
  return /[\p{L}\p{N}]/u.test(stem) ? cleaned : '';
}
