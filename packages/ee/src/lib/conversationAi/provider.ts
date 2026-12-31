// Community target for @enterprise/lib/conversationAi/provider.
export async function resolveConversationAiProvider(_tenantId: string): Promise<{ status: 'unavailable' }> {
  return { status: 'unavailable' };
}
