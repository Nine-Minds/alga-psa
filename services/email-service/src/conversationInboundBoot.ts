/** The EE build emits this optional entry into the same dist tree as admission.
 * The CE image contains neither the entry nor a static import of EE sources. */
export async function registerConversationInboundAtBoot(): Promise<void> {
  if (!['ee', 'enterprise'].includes(process.env.EDITION?.toLowerCase() ?? '')) return;
  const entry = '../../../ee/packages/email-conversations/src/registration.js';
  const { registerEmailConversationInboundRuntime } = await import(entry);
  registerEmailConversationInboundRuntime();
}
