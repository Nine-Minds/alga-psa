/**
 * Plain-language reading of a Microsoft identity platform token error, for the
 * errors whose fix lives in the customer's own Entra tenant rather than in
 * anything AlgaPSA holds.
 */

export function extractAadstsCode(text: string): string | null {
  const match = /AADSTS\d+/i.exec(text);
  return match ? match[0].toUpperCase() : null;
}

// AADSTS53000-53003: a Conditional Access policy refused to issue the token.
const CONDITIONAL_ACCESS_CODES = new Set(['AADSTS53000', 'AADSTS53001', 'AADSTS53002', 'AADSTS53003']);

/**
 * The policy ids Microsoft names in the error's `claims` challenge
 * (`{"access_token":{"capolids":{"values":[...]}}}`), escaped or not.
 */
export function conditionalAccessPolicyIds(text: string): string[] {
  const match = /capolids\\?"\s*:\s*\{[^}]*?values\\?"\s*:\s*\[([^\]]*)\]/i.exec(text);
  if (!match) return [];
  return [...match[1].matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)].map((id) => id[0]);
}

export function describeConditionalAccessBlock(text: string): string | null {
  const code = extractAadstsCode(text);
  if (!code || !CONDITIONAL_ACCESS_CODES.has(code)) return null;
  const policies = conditionalAccessPolicyIds(text);
  const policy = policies.length
    ? ` (${policies.length === 1 ? 'policy' : 'policies'} ${policies.join(', ')})`
    : '';
  return `A Conditional Access policy in your Microsoft tenant blocks the app registration on the selected `
    + `Microsoft profile from getting a Microsoft Graph token (${code})${policy}. Ask your Entra administrator to `
    + `exclude that app from the policy, or to allow sign-ins from AlgaPSA's servers in it.`;
}
