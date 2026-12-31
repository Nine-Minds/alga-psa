import { createConversationFileCleanupAdapter } from '@alga-psa/conversations/server';
import { createConversationFileStorage } from '@alga-psa/conversations/files/storage';
import { createTenantKnex } from '@alga-psa/db';

/** One bounded pass of one tenant. Importing the server entry registers the retention hooks. */
export async function conversationFileCleanupHandler(tenant: string) {
  const { knex } = await createTenantKnex(tenant);
  const storage = createConversationFileStorage(tenant);
  return createConversationFileCleanupAdapter(path => storage.delete(path))(knex, tenant);
}
