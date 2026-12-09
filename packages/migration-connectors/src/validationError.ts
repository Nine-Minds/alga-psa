import type { AmpDiagnostic } from '@alga-psa/migration-sdk';

/** Thrown by a connector whose written package fails AMP validation; carries the validator's findings. */
export class AmpConnectorValidationError extends Error {
  readonly diagnostics: AmpDiagnostic[];

  constructor(message: string, diagnostics: AmpDiagnostic[]) {
    super(message);
    this.diagnostics = diagnostics;
    this.name = 'AmpConnectorValidationError';
  }
}
