export async function registerEmailConversationKindAtBoot(): Promise<void> {
  const { registerEmailConversationKind } = await import('@enterprise/lib/conversations/registerEmailConversationKind');
  registerEmailConversationKind();
}
