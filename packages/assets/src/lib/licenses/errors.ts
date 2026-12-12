export type LicenseServiceErrorCode =
  | 'license_not_found'
  | 'checkout_not_found'
  | 'invalid_license_id'
  | 'invalid_client'
  | 'invalid_software'
  | 'invalid_vendor'
  | 'license_has_open_seats'
  | 'seats_below_used'
  | 'client_change_with_open_seats'
  | 'invalid_input'
  | 'secret_storage_error';

export class LicenseServiceError extends Error {
  readonly code: LicenseServiceErrorCode;

  constructor(code: LicenseServiceErrorCode, message: string) {
    super(message);
    this.name = 'LicenseServiceError';
    this.code = code;
  }
}

export function isLicenseServiceError(error: unknown): error is LicenseServiceError {
  return (
    error instanceof LicenseServiceError
    || (
      error instanceof Error
      && error.name === 'LicenseServiceError'
      && typeof (error as { code?: unknown }).code === 'string'
    )
  );
}
