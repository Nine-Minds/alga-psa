/**
 * Deny-by-default gate for the one Yeastar emulator override: an `http://`
 * PBX base URL. Real P-Series PBXs are always HTTPS; only the local emulator
 * on localhost:4120 is plain HTTP, and production is a hard second lock.
 */
const ENABLED_VALUES = new Set(['true', '1']);

export function isYeastarEmulatorModeEnabled(): boolean {
  if (process.env.NODE_ENV === 'production') {
    return false;
  }
  const raw = process.env.YEASTAR_EMULATOR_MODE?.trim().toLowerCase();
  return raw !== undefined && ENABLED_VALUES.has(raw);
}
