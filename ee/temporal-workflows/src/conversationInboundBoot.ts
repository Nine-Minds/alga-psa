export async function registerConversationInboundAtBoot(): Promise<void> {
  const { registerEmailConversationInboundRuntime } = await import('../../packages/email-conversations/src/registration.js');
  registerEmailConversationInboundRuntime();
}
