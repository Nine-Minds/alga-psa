import { compileLinearRegex } from '../../lib/linearRegex';

export function compileLegacyRegex(pattern: string) {
  if (!pattern) throw new Error('Legacy message pattern must not be empty');
  return compileLinearRegex(pattern);
}

export function isValidRegex(pattern: string): boolean {
  try {
    compileLegacyRegex(pattern);
    return true;
  } catch {
    return false;
  }
}
