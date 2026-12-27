import { buildInboundHeaderBag } from '../../lib/email/inboundHeaderBag';

/**
 * Downstream header bag (`EmailMessageDetails.headers`) from a mailparser
 * `ParsedMail.headers` map. Thin wrapper over the single shared implementation
 * in `inboundHeaderBag.ts`. The bag drops authentication and ARC headers.
 */
export function collectWireHeaders(parsedHeaders: unknown): Record<string, string> {
  return buildInboundHeaderBag({ headers: parsedHeaders });
}
