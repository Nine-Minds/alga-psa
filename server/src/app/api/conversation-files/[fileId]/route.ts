/**
 * Downloads a file of a named ticket conversation. Session only: internal users, no API key.
 * A closed capability, a missing file and a file the reader may not see are all 404.
 */
import { getApiKeyUserOverride, getSession } from '@alga-psa/auth';
import { getConnection } from '@alga-psa/db';
import { capabilityRouteGuard } from '@alga-psa/core/capability/server';
import { createConversationFileDownloadHandler } from '@alga-psa/conversations/files/download';
import { createConversationFileStorage } from '@alga-psa/conversations/files/storage';
import '@alga-psa/tickets/lib/conversations/registerTicketConversationAccess';

async function internalActor() {
  const session = await getSession();
  const user = session?.user;
  if (getApiKeyUserOverride() || user?.user_type !== 'internal' || !user.tenant || !user.id) return null;
  return { tenant: user.tenant, userId: user.id };
}

export async function GET(request: Request, context: { params: Promise<{ fileId: string }> }) {
  const actor = await internalActor();
  return createConversationFileDownloadHandler({
    // Without a session there is no tenant to ask about, and `resolveActor` answers 404.
    guard: () => actor ? capabilityRouteGuard('ticket-conversations', actor.tenant, 'serves') : null,
    resolveActor: async () => actor,
    getDb: () => getConnection(actor!.tenant),
    storage: createConversationFileStorage,
  })(request, context);
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
