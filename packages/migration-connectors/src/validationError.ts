import type { AmpDiagnostic } from '@alga-psa/migration-sdk';

/** Thrown by a connector whose written package fails AMP validation; carries the validator's findings. */
export class AmpConnectorValidationError extends Error {
  readonly diagnostics: AmpDiagnostic[];

  readonly diagnosticCount: number;

  constructor(message: string, diagnostics: AmpDiagnostic[], diagnosticCount = diagnostics.length) {
    super(message);
    this.diagnostics = diagnostics;
    this.diagnosticCount = diagnosticCount;
    this.name = 'AmpConnectorValidationError';
  }
}
