import type { Knex } from 'knex';
import { createConversationFileStorage } from '@alga-psa/conversations/files/storage';
import { reconcileEmailConversationSends } from '@alga-psa/ee-email-conversations';

export function recoverEmailConversationSends(db: Knex, tenantId?: string): Promise<void> {
  return reconcileEmailConversationSends(db, createConversationFileStorage, tenantId);
}
