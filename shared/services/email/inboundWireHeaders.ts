import { buildInboundHeaderBag } from '../../lib/email/inboundHeaderBag';

/**
 * Downstream header bag (`EmailMessageDetails.headers`) from a mailparser
 * `ParsedMail.headers` map. Thin wrapper over the single shared implementation
 * in `inboundHeaderBag.ts`; repeated headers (Authentication-Results, ARC-*)
 * keep every value, `\n`-joined in wire order.
 */
export function collectWireHeaders(parsedHeaders: unknown): Record<string, string> {
  return buildInboundHeaderBag({ headers: parsedHeaders });
}
