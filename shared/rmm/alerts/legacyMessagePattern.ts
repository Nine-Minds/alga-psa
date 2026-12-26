/**
 * The only place a tenant's RMM message pattern is compiled or matched. Matching
 * runs on RE2 (linear in the text), never on native RegExp. Server only:
 * contracts.ts reaches the browser and must not import this module.
 *
 * Linear is not the same as cheap. Both the time to compile a pattern and the
 * time to match it grow with its expanded size, which a short pattern can
 * inflate (`[ab]{0,1000}`), so both are limited.
 */
import { RE2JS } from 're2js';
import type { RmmAlertPatternIssue } from './contracts';

export const MAX_PATTERN_LENGTH = 512;
export const MAX_PROGRAM_SIZE = 600;

/**
 * Ceiling on the size estimate, checked before compiling. It is looser than
 * MAX_PROGRAM_SIZE because RE2 can merge alternatives into fewer instructions
 * than the estimate counts.
 */
const MAX_ESTIMATED_SIZE = 4 * MAX_PROGRAM_SIZE;

/**
 * Compile work one evaluation or list call may spend, in units of roughly one
 * to three microseconds. It is charged whether or not the result is cached, so
 * the same rules are skipped on every call.
 */
export const COMPILE_BUDGET = 150_000;
const COMPILE_BASE_COST = 100;
/** A character class such as \p{L} is one instruction but slow to build. */
const COMPILE_CLASS_COST = 50;

/** Each entry can grow a lazy DFA of up to 8 MB, so the cache stays small. */
const CACHE_LIMIT = 128;

export interface CompileBudget {
  remaining: number;
}

export function createCompileBudget(): CompileBudget {
  return { remaining: COMPILE_BUDGET };
}

export type CompiledMessagePattern =
  | { ok: true; size: number; test: (text: string) => boolean }
  /** `over_budget` says nothing about the pattern: this call ran out of compile work. */
  | { ok: false; reason: RmmAlertPatternIssue | 'over_budget' };

const cache = new Map<string, CompiledMessagePattern>();

export function compileLegacyMessagePattern(pattern: string, budget?: CompileBudget): CompiledMessagePattern {
  if (pattern.length > MAX_PATTERN_LENGTH) return { ok: false, reason: 'too_complex' };
  // Syntax check only; this RegExp is never run. RE2 alone would accept (?i).
  try { new RegExp(pattern); } catch { return { ok: false, reason: 'invalid' }; }

  let translated: string;
  try { translated = RE2JS.translateRegExp(pattern); } catch { return { ok: false, reason: 'unsupported' }; }
  const { size, classes, zeroPaddedRepeat } = estimateSize(translated);
  // RE2 reads a{05} as that literal text, so the rule would silently stop matching.
  if (zeroPaddedRepeat) return { ok: false, reason: 'unsupported' };
  if (size > MAX_ESTIMATED_SIZE) return { ok: false, reason: 'too_complex' };

  if (budget) {
    const cost = COMPILE_BASE_COST + size + pattern.length + classes * COMPILE_CLASS_COST;
    if (cost > budget.remaining) return { ok: false, reason: 'over_budget' };
    budget.remaining -= cost;
  }

  const cached = cache.get(pattern);
  const result = cached ?? compile(translated);
  // Re-insert so the Map's insertion order tracks recency.
  cache.delete(pattern);
  cache.set(pattern, result);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
  return result;
}

function compile(translated: string): CompiledMessagePattern {
  try {
    const compiled = RE2JS.compile(translated);
    const size = compiled.programSize();
    if (size > MAX_PROGRAM_SIZE) return { ok: false, reason: 'too_complex' };
    return { ok: true, size, test: (text) => compiled.test(text) };
  } catch {
    return { ok: false, reason: 'unsupported' };
  }
}

/**
 * Approximates the instructions RE2 will emit, from the pattern text alone:
 * atoms count one each and counted repeats multiply their operand. It only has
 * to follow RE2's syntax closely enough that nothing expensive looks cheap.
 */
function estimateSize(source: string): { size: number; classes: number; zeroPaddedRepeat: boolean } {
  const groups: Array<{ total: number; capturing: boolean }> = [];
  let total = 0;
  let last = 0;
  let classes = 0;
  let zeroPaddedRepeat = false;
  let i = 0;

  const atom = (size: number) => { total += size; last = size; };
  const repeat = (size: number) => { total += size - last; last = size; };
  const quantifierEnd = (end: number) => (source[end] === '?' ? end + 1 : end);
  /** Index after the escape at `at`, including a braced or named argument. */
  const escapeEnd = (at: number) => {
    const kind = source[at + 1];
    if ((kind === 'x' || kind === 'p' || kind === 'P') && source[at + 2] === '{') {
      const close = source.indexOf('}', at + 3);
      return close < 0 ? source.length : close + 1;
    }
    if (kind === 'x') return at + 4;
    return kind === 'p' || kind === 'P' ? at + 3 : at + 2;
  };

  const counted = /\{(0|[1-9]\d*)(,(0|[1-9]\d*)?)?\}/y;
  /** A repeat natively, but literal text to RE2 when a count has a leading zero. */
  const nativeCounted = /\{\d+(,\d*)?\}/y;

  while (i < source.length) {
    const char = source[i];
    if (char === '\\') {
      if (source[i + 1] === 'Q') {
        const close = source.indexOf('\\E', i + 2);
        const end = close < 0 ? source.length : close;
        for (let j = i + 2; j < end; j += 1) atom(1);
        i = close < 0 ? source.length : close + 2;
        continue;
      }
      if ('pPdDsSwW'.includes(source[i + 1])) classes += 1;
      atom(1);
      i = escapeEnd(i);
    } else if (char === '[') {
      let j = source[i + 1] === '^' ? i + 2 : i + 1;
      if (source[j] === ']') j += 1;
      while (j < source.length && source[j] !== ']') {
        if (source.startsWith('[:', j) && source.indexOf(':]', j + 2) >= 0) {
          classes += 1;
          j = source.indexOf(':]', j + 2) + 2;
        } else if (source[j] === '\\') {
          if ('pPdDsSwW'.includes(source[j + 1])) classes += 1;
          j = escapeEnd(j);
        } else {
          j += 1;
        }
      }
      classes += 1;
      atom(1);
      i = j + 1;
    } else if (char === '(') {
      const prefix = /\(\?(?:P?<[^=!>][^>]*>|<[=!]|[=!:])?/y;
      prefix.lastIndex = i;
      const opening = prefix.exec(source)?.[0];
      groups.push({ total, capturing: opening === undefined || opening.endsWith('>') });
      total = 0;
      i += opening?.length ?? 1;
    } else if (char === ')') {
      const group = groups.pop();
      const size = Math.max(1, total) + (group?.capturing ? 2 : 0);
      total = group?.total ?? 0;
      atom(size);
      i += 1;
    } else if (char === '*' || char === '+' || char === '?') {
      repeat(last + (char === '*' ? 2 : 1));
      i = quantifierEnd(i + 1);
    } else {
      counted.lastIndex = i;
      const bounds = char === '{' ? counted.exec(source) : null;
      if (bounds) {
        const min = Number(bounds[1]);
        const max = bounds[2] === undefined ? min : bounds[3] === undefined ? -1 : Number(bounds[3]);
        const size = max === -1
          ? (min === 0 ? last + 2 : min * last + 1)
          : max * last + Math.max(0, max - min);
        repeat(Math.max(1, size));
        i = quantifierEnd(i + bounds[0].length);
      } else {
        // \Q text and classes are consumed above, so this brace is unescaped.
        nativeCounted.lastIndex = i;
        if (char === '{' && nativeCounted.test(source)) zeroPaddedRepeat = true;
        atom(1);
        i += 1;
      }
    }
  }
  // Unbalanced groups are rejected by the syntax check; count them anyway.
  for (const group of groups) total += group.total;
  return { size: total, classes, zeroPaddedRepeat };
}
