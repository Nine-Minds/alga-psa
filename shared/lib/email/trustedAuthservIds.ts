/**
 * authserv-ids whose topmost Authentication-Results block we accept as written by the
 * provider's own receiving MTA rather than by the sender. Compared exactly and
 * case-insensitively after the header is unfolded and comments are stripped.
 */

/**
 * Gmail: Google stamps `Authentication-Results: mx.google.com; spf=...; dkim=...; dmarc=...`
 * at the top of every delivered message. Source: Google Workspace Admin Help, "Message
 * headers" / "Read the full message header" (Authentication-Results line).
 */
export const GOOGLE_TRUSTED_AUTHSERV_IDS: readonly string[] = ['mx.google.com'];

/**
 * Microsoft 365 / Exchange Online (Graph and MIME fetch). Sources:
 *  - `mx.microsoft.com`: authserv-id Microsoft's inbound edge writes in
 *    `ARC-Authentication-Results: i=1; mx.microsoft.com 1; spf=...` and in
 *    `Authentication-Results` on Exchange Online / outlook.com delivered mail.
 *  - Exchange Online frequently writes `Authentication-Results: spf=pass (...) ...` with NO
 *    authserv-id (Microsoft Learn Q&A "Authentication-results header written by Outlook
 *    violates RFC"; Learn "Anti-spam message headers in Microsoft 365"). That form is
 *    accepted for Microsoft providers only via MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID, and
 *    still only as the topmost block.
 * Completeness of this list has NOT been confirmed against Microsoft documentation.
 */
export const MICROSOFT_TRUSTED_AUTHSERV_IDS: readonly string[] = ['mx.microsoft.com'];
export const MICROSOFT_TRUSTS_OMITTED_AUTHSERV_ID = true;
