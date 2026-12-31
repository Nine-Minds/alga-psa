import type { EmailMessageDetails } from '../../../interfaces/inbound-email.interfaces';
import { buildSenderAuthEvidence, extractAuthservId } from '../senderAuthVerification';

function authenticationResultsHeaderValue(headers: Record<string, string> | undefined): string | undefined {
  return Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'authentication-results')?.[1];
}

/**
 * Test fixture standing in for ingestion: stamps trusted `senderAuth` evidence from a
 * fixture's raw Authentication-Results header, trusting whatever authserv-id the header
 * names (or the omitted-id form). Production code never does this: real ingestion paths
 * trust only provider-owned authserv-ids (see trustedAuthservIds.ts).
 * Returns the message unchanged when it has no header or already carries `senderAuth`.
 */
export function stampSenderAuth<T extends Partial<EmailMessageDetails>>(emailData: T): T {
  if (emailData.senderAuth) return emailData;
  const header = authenticationResultsHeaderValue(emailData.headers);
  if (!header) return emailData;
  // Unfold RFC 5322 continuation lines (leading whitespace) so a folded header stays one value.
  const values = header.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);
  const topmost = values[0];
  const authservId = extractAuthservId(topmost);
  return {
    ...emailData,
    senderAuth: buildSenderAuthEvidence({
      provider: emailData.provider ?? 'google',
      authenticationResults: values,
      fromEmail: emailData.from?.email,
      trustedAuthservIds: authservId ? [authservId] : [],
      trustOmittedAuthservId: authservId === null,
    }),
  };
}
