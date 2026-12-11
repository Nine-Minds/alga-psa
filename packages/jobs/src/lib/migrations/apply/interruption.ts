/** Retryable loss of an activity/session, distinct from terminal domain errors. */
export class MigrationApplyInterruptedError extends Error {
  constructor(message = 'Migration activity interrupted', options?: ErrorOptions) {
    super(message, options);
    this.name = 'MigrationApplyInterruptedError';
  }
}

export function isMigrationConnectionInterruption(error: unknown): boolean {
  if (error instanceof MigrationApplyInterruptedError) return true;
  const code = (error as { code?: string })?.code;
  return Boolean(code && (code.startsWith('08') || ['57P01', '57P02', '57P03', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'].includes(code)))
    || /connection (?:terminated|closed|lost)|session (?:disconnected|cannot be replaced)/i.test(error instanceof Error ? error.message : '');
}

export function assertMigrationActivityActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new MigrationApplyInterruptedError();
}
