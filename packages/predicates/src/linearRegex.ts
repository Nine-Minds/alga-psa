import { RE2JS } from 're2js';

const MAX_PROGRAM_SIZE = 2048;
const MAX_CAPTURE_GROUPS = 50;

interface RegexOptions {
  maxLength?: number;
  ignoreCase?: boolean;
  multiline?: boolean;
  dotAll?: boolean;
}

/** Compile an authored pattern without enabling RE2JS's optional lookbehind extension. */
export function compileLinearRegex(pattern: string, options: RegexOptions = {}): RE2JS {
  const { maxLength = 1024, ignoreCase, multiline, dotAll } = options;
  if (pattern.length > maxLength) {
    throw new Error(`Pattern exceeds maximum length of ${maxLength}`);
  }
  const flags = (ignoreCase ? RE2JS.CASE_INSENSITIVE : 0) |
    (multiline ? RE2JS.MULTILINE : 0) |
    (dotAll ? RE2JS.DOTALL : 0);
  const compiled = RE2JS.compile(RE2JS.translateRegExp(pattern), flags);
  // Expanded repetitions and capture bookkeeping have costs beyond source length.
  if (compiled.programSize() > MAX_PROGRAM_SIZE || compiled.groupCount() > MAX_CAPTURE_GROUPS) {
    throw new Error('Pattern exceeds the compiled complexity limit');
  }
  return compiled;
}

export function isValidLinearRegex(pattern: string, options?: RegexOptions): boolean {
  try {
    compileLinearRegex(pattern, options);
    return true;
  } catch {
    return false;
  }
}
