import { expect, it } from 'vitest';
import { resolveConversationAiProvider } from '@enterprise/lib/conversationAi/provider';

it('T027 resolves the Community AI provider to unavailable', async () => {
  await expect(resolveConversationAiProvider('00000000-0000-0000-0000-000000000001'))
    .resolves.toEqual({ status: 'unavailable' });
});
