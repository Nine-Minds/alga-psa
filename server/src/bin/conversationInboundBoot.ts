import { isEnterprise } from '@alga-psa/core/features';

/** The standalone TS runner has no Next edition alias overrides. */
export async function registerConversationInboundAtBoot(): Promise<void> {
  if (!isEnterprise) return;
  const entry = '../../../ee/packages/email-conversations/src/registration.js';
  const { registerEmailConversationInboundRuntime } = await import(entry);
  registerEmailConversationInboundRuntime();
}
