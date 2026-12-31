/** Reply and forward subject prefixes of common mail clients (en, de, sv/da/no, nl, pl, it, pt, fr). */
const REPLY_PREFIXES = new Set(['re', 'aw', 'sv', 'antw', 'odp', 'r', 'rif', 'res']);
const FORWARD_PREFIXES = new Set(['fwd', 'fw', 'wg', 'tr', 'i', 'enc']);

/** Leading word, an optional counter (`Re[2]:`, `Re(2):`, `Re^2:`), then a colon. */
const SUBJECT_PREFIX_PATTERN = /^\s*([a-z]+)\s*(?:\[\d+\]|\(\d+\)|\^\d+)?\s*[:\uFF1A]/i;

/** Classifies a subject by its outermost prefix only, so `Fwd: Re: x` is a forward. */
export function classifySubjectPrefix(subject: string | null | undefined): 'reply' | 'forward' | 'none' {
  const prefix = SUBJECT_PREFIX_PATTERN.exec(subject ?? '')?.[1]?.toLowerCase();
  if (!prefix) return 'none';
  if (REPLY_PREFIXES.has(prefix)) return 'reply';
  return FORWARD_PREFIXES.has(prefix) ? 'forward' : 'none';
}
