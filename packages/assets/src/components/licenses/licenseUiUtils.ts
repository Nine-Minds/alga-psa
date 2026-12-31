import type { CheckoutHolderKind, SoftwareLicenseView } from '@alga-psa/types';
import { calendarDateToLocalDate } from '../../lib/calendarDate';

/** Holder kinds a license seat may be checked out to (F2). */
export const LICENSE_SEAT_HOLDER_KINDS: readonly CheckoutHolderKind[] = ['contact', 'user', 'asset'];

/** A license is "expiring soon" when it expires within this many days. */
export const LICENSE_EXPIRING_SOON_DAYS = 30;

export type LicenseExpiryState = 'none' | 'active' | 'expiring_soon' | 'expired';

export const LICENSES_LIST_CACHE_KEY = 'licenses:list';
export const licenseDetailCacheKey = (licenseId: string) => ['licenses', 'detail', licenseId] as const;
export const licenseSeatsCacheKey = (licenseId: string) => ['licenses', 'seats', licenseId] as const;
export const assetLicenseSeatsCacheKey = (assetId: string) => ['asset', assetId, 'license-seats'] as const;

export function licenseDetailHref(licenseId: string): string {
  return `/msp/assets/licenses/${licenseId}`;
}

/** The leading `YYYY-MM-DD` of a stored timestamp; license dates are calendar dates stored at UTC midnight. */
export function licenseCalendarDate(value: string | null | undefined): string | null {
  const match = value ? /^(\d{4}-\d{2}-\d{2})/.exec(value) : null;
  return match ? match[1] : null;
}

export function formatLicenseDate(value: string | null | undefined): string | null {
  const local = calendarDateToLocalDate(value);
  return local ? local.toLocaleDateString() : null;
}

function daysBetween(fromYmd: string, toYmd: string): number {
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

/**
 * Display-only expiry classification. `todayYmd` is the caller's calendar date
 * (`getCurrentDateInUserTimeZone()`); the expiry trigger itself belongs to S29.
 */
export function getLicenseExpiryState(
  expirationDate: string | null | undefined,
  todayYmd: string,
): LicenseExpiryState {
  const expires = licenseCalendarDate(expirationDate);
  if (!expires) return 'none';
  const daysLeft = daysBetween(todayYmd, expires);
  if (daysLeft < 0) return 'expired';
  if (daysLeft <= LICENSE_EXPIRING_SOON_DAYS) return 'expiring_soon';
  return 'active';
}

/** `18 / 25` */
export function formatSeatUsage(used: number, total: number): string {
  return `${used} / ${total}`;
}

export function seatUsagePercent(used: number, total: number): number {
  if (!total || total <= 0) return 0;
  return Math.min(100, Math.round((used / total) * 100));
}

/** Check-in is meaningful only for reassignable licenses; otherwise the engine refuses it. */
export function canCheckInSeat(license: Pick<SoftwareLicenseView, 'reassignable'>): boolean {
  return license.reassignable;
}

type SwrMutate = (matcher: (key: unknown) => boolean) => unknown;

/** Revalidate every license surface: list, detail, seat table, and asset-detail seat cards. */
export function revalidateLicenseCaches(mutate: SwrMutate): void {
  void mutate((key) => {
    if (!Array.isArray(key)) return false;
    if (key[0] === LICENSES_LIST_CACHE_KEY || key[0] === 'licenses') return true;
    return key[0] === 'asset' && key[2] === 'license-seats';
  });
}
