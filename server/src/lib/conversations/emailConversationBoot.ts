export async function registerEmailConversationKindAtBoot(): Promise<void> {
  const { registerEmailConversationInboundRuntime } = await import('@enterprise/lib/conversations/registerEmailConversationKind');
  registerEmailConversationInboundRuntime();
}
