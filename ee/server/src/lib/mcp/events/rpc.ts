import { getConnection } from '@/lib/db/db';
import { runWithTenant } from '@alga-psa/db';
import { reader } from './access';
import { definitions, EventError, type Owner } from './protocol';
import { subscribe } from './subscriptions';

type Message = { id?: string | number | null; method?: string; params?: Record<string, unknown> };

export async function handleEventRpc(owner: Owner, message: Message) {
  const id = message.id ?? null;
  const params = message.params ?? {};
  try {
    const result = await runWithTenant(owner.tenant, async () => {
      const db = await getConnection(owner.tenant);
      switch (message.method) {
        case 'events/list':
          await reader(db, owner);
          return { events: definitions };
        case 'events/subscribe':
          return subscribe(db, owner, params, false);
        case 'events/unsubscribe':
          return subscribe(db, owner, params, true);
        default:
          throw new EventError(-32601, 'Method not found');
      }
    });
    return { jsonrpc: '2.0', id, result };
  } catch (error) {
    const failure = error instanceof EventError ? error : new EventError(-32603, 'Event operation failed');
    return { jsonrpc: '2.0', id, error: {
      code: failure.code, message: failure.message, ...(failure.reason && { data: { reason: failure.reason } }),
    } };
  }
}
