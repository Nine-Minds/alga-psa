import { describeMicrosoftGraphFailureForLog } from '@alga-psa/shared/services/email/emailLogRedaction';
import { EmailProviderError } from '@alga-psa/types';

export function describeMicrosoftProviderFailureForLog(error: unknown) {
  if (error instanceof EmailProviderError) {
    return describeMicrosoftGraphFailureForLog(error.errorCode === 'INIT_FAILED'
      ? error.metadata?.graphDiagnostics
      : {
        status: error.metadata?.status,
        code: error.errorCode,
        requestId: error.metadata?.requestId,
      });
  }
  return describeMicrosoftGraphFailureForLog(error);
}
