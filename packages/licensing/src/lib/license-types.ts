/**
 * Types for the offline signed-license system.
 * Licenses are compact ES256-signed JWTs issued by Nine Minds.
 */

/** Active paid tier that can be encoded in a newly issued license. */
export type LicenseTier = 'pro';

/** Parsed claims from a verified license JWT. */
export interface LicenseClaims {
  /** Issuer — always "nineminds-license" */
  iss: string;
  /** Unique license id (for support/lookup) */
  sub: string;
  /** Customer name shown in the UI */
  cust: string;
  /** Tier unlocked by this license */
  tier: LicenseTier;
  /**
   * Optional seat count. ENFORCED on EE self-host at paid tiers: user creation
   * is blocked at this many active internal users (see
   * ee/server/src/lib/license/userSeatGuard.ts). Absent = unlimited. Customers
   * change it in the licensing portal; the new count arrives via check-in
   * re-sign (or the License page's "Refresh license now").
   */
  seats?: number;
  /** Purchased customer-technician capacity. Absent means zero, never unlimited.
   * Valid only for the sponsoring tenant identified by `aud`; separate from MSP seats.
   */
  co_managed_seats?: number;
  /** Issued-at (seconds since epoch) */
  iat: number;
  /** Expiry (seconds since epoch) */
  exp: number;
  /**
   * Optional audience binding: the tenant UUID this license was issued for. When
   * present, the license is only valid on the appliance whose tenant matches;
   * absent means unbound (legacy) and is accepted on any appliance. Enforced at
   * activation (submitLicense, connectAppliance, the appliance Temporal
   * activities) and at runtime by resolveSelfHostTier.
   */
  aud?: string;
}

/** Reason a license failed verification. */
export type LicenseVerifyFailReason =
  | 'expired'
  | 'bad_signature'
  | 'unknown_kid'
  | 'malformed';

/** Result of verifyLicense(). */
export type LicenseVerifyResult =
  | { valid: true; claims: LicenseClaims }
  | {
      valid: false;
      reason: LicenseVerifyFailReason;
      /**
       * Only on `reason: 'expired'`: the (signature-verified) token's `exp`, in
       * unix seconds, so callers can say when a lapsed license ended.
       */
      expiredAt?: number;
      /**
       * Only on `reason: 'expired'`: the (signature-verified) token's `aud`, so
       * callers can tell a lapsed license from one issued to another tenant.
       */
      aud?: string;
    };

/**
 * Type guard for a failed verification result (the member carrying `reason`).
 * Use this instead of relying on control-flow narrowing of `result.valid`, which
 * the `ee/server` tsconfig's module resolution doesn't apply consistently.
 */
export function isLicenseVerifyFailure(
  result: LicenseVerifyResult,
): result is { valid: false; reason: LicenseVerifyFailReason; expiredAt?: number; aud?: string } {
  return !result.valid;
}
