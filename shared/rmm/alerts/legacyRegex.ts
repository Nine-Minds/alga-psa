import { RE2JS } from 're2js';

// Keep compilation bounded as well as matching. Use the default RE2 syntax,
// without the optional lookaround extensions.
const MAX_PATTERN_LENGTH = 1024;

export function compileLegacyRegex(pattern: string): RE2JS {
  if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error('Legacy message pattern length is out of bounds');
  }
  return RE2JS.compile(pattern);
}

export function isValidRegex(pattern: string): boolean {
  try {
    compileLegacyRegex(pattern);
    return true;
  } catch {
    return false;
  }
}
