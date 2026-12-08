import type { AmpDiagnostic } from '@alga-psa/migration-sdk';

/** Thrown by a connector whose written package fails AMP validation; carries the validator's findings. */
export class AmpConnectorValidationError extends Error {
  constructor(message: string, readonly diagnostics: AmpDiagnostic[]) {
    super(message);
    this.name = 'AmpConnectorValidationError';
  }
}
