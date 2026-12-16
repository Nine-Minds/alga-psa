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

type ConnectorInputFailure =
  | { code: 'MSP_MANAGER_INVALID_JSON'; context: { feed: string } }
  | { code: 'SOURCE_ID_COLUMN_MISSING'; context: { feed: string } }
  | { code: 'SOURCE_ID_MISSING'; context: { feed: string; column: string } }
  | { code: 'ATTACHMENT_IDS_MISSING' };

/** The CLI reads the message. Migration jobs persist the translatable detail. */
export class AmpConnectorInputError extends Error {
  readonly detail: ConnectorInputFailure;

  constructor(detail: ConnectorInputFailure) {
    super(detail.code === 'SOURCE_ID_COLUMN_MISSING'
      ? `${detail.context.feed} requires a source record ID column.`
      : detail.code === 'SOURCE_ID_MISSING'
        ? `${detail.context.feed} requires ${detail.context.column} for each record.`
        : detail.code === 'MSP_MANAGER_INVALID_JSON'
          ? `The MSP Manager feed ${detail.context.feed} contains invalid JSON.`
          : 'Attachment metadata requires file and ticket identifiers.');
    this.name = 'AmpConnectorInputError';
    this.detail = detail;
  }
}
