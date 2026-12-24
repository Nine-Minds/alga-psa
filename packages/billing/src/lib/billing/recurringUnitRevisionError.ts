/**
 * Domain error for rejected recurring-unit revision scheduling (e.g., occupied
 * boundary conflict, billed-period refusal, invalid quantity/rate).
 *
 * Lives in its own dependency-free module so action error mappers can match it
 * without pulling in the DB-backed configuration service graph (or breaking
 * unit tests that mock `contractLineServiceConfigurationService`).
 */
export class RecurringUnitRevisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecurringUnitRevisionError';
  }
}

/** Cross-bundle safe check: a bundled copy of the class defeats instanceof. */
export function isRecurringUnitRevisionError(error: unknown): error is Error {
  return (
    error instanceof RecurringUnitRevisionError ||
    (error instanceof Error && error.name === 'RecurringUnitRevisionError') ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'RecurringUnitRevisionError' &&
      typeof (error as { message?: unknown }).message === 'string')
  );
}
