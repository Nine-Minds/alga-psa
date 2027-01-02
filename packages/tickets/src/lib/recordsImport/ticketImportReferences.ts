import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { createClientWithDefaults } from '@alga-psa/shared/models/clientCreation';
import { createContactAs } from '@alga-psa/shared/models/contactCreateCommand';
import { boardFieldKind, loadBoard, type BoardFieldBoard } from '@alga-psa/shared/lib/tickets/boardFieldRules';
import type { RecordsImportRowContext } from '@alga-psa/shared/lib/recordsImport/definition';
import { findClientsByName, refuseRow, type RowAccess } from '@alga-psa/shared/lib/recordsImport/rowAccess';
import type { RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import { ticketImportNameKey, type TicketImportCreateKind, type TicketImportFileRow, type TicketImportOptions } from './fields';
import { failRow, ticketMessage } from './ticketImportMessages';

interface ResolvedClient {
  clientId: string;
  warnings: RecordsImportMessage[];
}

const MAX_MERGE_HOPS = 10;

/**
 * Where a client the row names actually lives: a merged client's tickets go to the client it was
 * merged into. The preview offers active clients only, so a name of a merged or inactive one comes
 * here as a "new" client; neither is ever filed silently.
 */
async function settleClient(
  db: ReturnType<typeof tenantDb>, access: RowAccess, clientId: string,
  authorizeClient: (clientId: string) => Promise<void>,
): Promise<ResolvedClient | null> {
  let client = await db.table('clients').where({ client_id: clientId })
    .first('client_id', 'client_name', 'is_inactive', 'merged_into_client_id');
  if (!client || !await access.scope.permits('client', client.client_id)) return null;
  const named = client.client_name as string;
  for (let hops = 0; client?.merged_into_client_id && hops < MAX_MERGE_HOPS; hops++) {
    await authorizeClient(client.merged_into_client_id);
    client = await db.table('clients').where({ client_id: client.merged_into_client_id })
      .first('client_id', 'client_name', 'is_inactive', 'merged_into_client_id');
  }
  if (!client || client.merged_into_client_id || !await access.scope.permits('client', client.client_id)) return null;
  if (client.is_inactive) {
    failRow('clientInactive', `The client ${client.client_name} is inactive. Reactivate it, or map these rows to another client.`, { name: client.client_name });
  }
  if (client.client_id === clientId) return { clientId, warnings: [] };
  return {
    clientId: client.client_id,
    warnings: [ticketMessage('import.clientMerged', `The client ${named} was merged into ${client.client_name}, so the ticket was filed under ${client.client_name}.`, { name: named, target: client.client_name })],
  };
}

/** The row's client. A client the user cannot see and one that does not exist get the same answer. */
export async function resolveTicketClient(
  { trx, tenant }: RecordsImportRowContext, access: RowAccess, row: TicketImportFileRow,
  authorizeClient: (clientId: string) => Promise<void>,
): Promise<ResolvedClient> {
  const db = tenantDb(trx, tenant);
  if (row.client_id) return await settleClient(db, access, row.client_id, authorizeClient) ?? refuseRow();

  const name = row.new_client?.trim();
  if (!name) return failRow('clientMissing', 'Client is required');
  // An earlier row may have created it, or somebody else since the preview.
  const matches = await findClientsByName(db, name);
  const visible: ResolvedClient[] = [];
  for (const { client_id } of matches) {
    await authorizeClient(client_id);
    const settled = await settleClient(db, access, client_id, authorizeClient);
    if (settled && !visible.some((other) => other.clientId === settled.clientId)) visible.push(settled);
  }
  if (visible.length > 1) failRow('clientAmbiguous', `Several clients are named ${name} with different capitals`, { name });
  if (visible.length === 1) return visible[0];
  if (matches.length > 0 || !await access.can('client', 'create')) refuseRow();
  const clientId = randomUUID();
  await authorizeClient(clientId);
  const created = await createClientWithDefaults(trx, tenant, {
    client_id: clientId,
    client_name: name,
    client_type: row.new_client_type === 'individual' ? 'individual' : 'company',
    is_inactive: false,
  });
  return { clientId: created.client_id, warnings: [] };
}

/** The row's contact, always one of its client. Creates the contact the row names, unless the client has one. */
export async function resolveTicketContact(
  { trx, tenant, user }: RecordsImportRowContext, access: RowAccess, row: TicketImportFileRow, clientId: string,
): Promise<{ contactId: string | undefined; warnings: RecordsImportMessage[] }> {
  const contacts = () => tenantDb(trx, tenant).table('contacts');
  if (row.contact_id) {
    const contact = await contacts().where({ contact_name_id: row.contact_id }).first('client_id');
    if (!contact || !await access.scope.permits('contact', row.contact_id)) refuseRow();
    if (contact.client_id === clientId) return { contactId: row.contact_id, warnings: [] };
    return {
      contactId: undefined,
      warnings: [ticketMessage('import.contactCleared', 'The contact belongs to another client, so the ticket was imported without it.')],
    };
  }

  const name = row.new_contact?.trim();
  if (!name) return { contactId: undefined, warnings: [] };
  // An inactive contact of that name is left alone, as the preview does: the row gets a new one.
  const existing = await contacts().where({ client_id: clientId, is_inactive: false }).whereRaw('lower(full_name) = lower(?)', [name])
    .orderBy('created_at').orderBy('contact_name_id').first('contact_name_id');
  if (existing) {
    if (!await access.scope.permits('contact', existing.contact_name_id)) refuseRow();
    return { contactId: existing.contact_name_id, warnings: [] };
  }
  const created = await createContactAs(trx, {
    tenant,
    actor: user,
    input: { full_name: name, client_id: clientId, is_inactive: false },
    allowMissingEmail: true, // the file carries a contact's name and nothing else
  });
  return { contactId: created.contact_name_id, warnings: [] };
}

export interface BoardTicketStatus {
  status_id: string;
  name: string;
  is_closed: boolean;
  is_default: boolean;
}

export async function listBoardTicketStatuses(trx: Knex.Transaction, tenant: string, boardId: string): Promise<BoardTicketStatus[]> {
  return tenantDb(trx, tenant).table('statuses').where({ board_id: boardId, status_type: 'ticket' })
    .orderBy('order_number').select('status_id', 'name', 'is_closed', 'is_default');
}

interface CreatableKind {
  table: 'statuses' | 'priorities' | 'categories';
  /** Where the options of the import list its confirmed names. */
  confirmed: TicketImportCreateKind;
  id: string;
  name: string;
  permission: readonly [resource: string, action: string];
  /** Rows the name is looked up in. */
  scope(boardId: string): Record<string, unknown>;
  assertBoardAllows(board: BoardFieldBoard, name: string): void;
  /** Columns of a new row besides its id, name, scope and creator. */
  values(rows: () => Knex.QueryBuilder): Promise<Record<string, unknown>>;
}

const nextOrder = async (rows: () => Knex.QueryBuilder): Promise<number> => {
  const last = await rows().max('order_number as max').first() as { max: number | null } | undefined;
  return Number(last?.max ?? 0) + 1;
};

const CREATABLE: Record<'status' | 'priority' | 'category', CreatableKind> = {
  status: {
    table: 'statuses',
    confirmed: 'statuses',
    id: 'status_id',
    name: 'name',
    permission: ['ticket_settings', 'update'],
    scope: (board_id) => ({ board_id, status_type: 'ticket' }),
    assertBoardAllows: () => undefined,
    values: async (rows) => ({ order_number: await nextOrder(rows), is_closed: false, is_default: false }),
  },
  priority: {
    table: 'priorities',
    confirmed: 'priorities',
    id: 'priority_id',
    name: 'priority_name',
    permission: ['priority', 'create'],
    scope: () => ({ item_type: 'ticket' }),
    assertBoardAllows: (board, name) => {
      if (boardFieldKind(board.priority_type) === 'itil') {
        failRow('priorityOnItilBoard', `Priority "${name}" cannot be created on a board that uses ITIL priorities`, { name });
      }
    },
    values: async (rows) => ({ order_number: await nextOrder(rows), color: '#6B7280', is_from_itil_standard: false }),
  },
  category: {
    table: 'categories',
    confirmed: 'categories',
    id: 'category_id',
    name: 'category_name',
    permission: ['ticket_settings', 'update'],
    scope: (board_id) => ({ board_id, parent_category: null }),
    assertBoardAllows: (board, name) => {
      if (boardFieldKind(board.category_type) === 'itil') {
        failRow('categoryOnItilBoard', `Category "${name}" cannot be created on a board that uses the standard ITIL categories`, { name });
      }
    },
    values: async () => ({}),
  },
};

/**
 * The status, priority or category a row names: the first row that needs it creates it, and every later one finds it
 * by its name. It is created in the row's transaction, so a row that fails leaves none behind.
 */
export async function findOrCreateNamed(
  { trx, tenant, user }: RecordsImportRowContext,
  access: RowAccess,
  { boardId, create }: TicketImportOptions,
  kindName: keyof typeof CREATABLE,
  rawName: string,
): Promise<string> {
  const kind = CREATABLE[kindName];
  const name = rawName.trim();
  if (!create[kind.confirmed].some((confirmed) => ticketImportNameKey(confirmed) === ticketImportNameKey(name))) {
    failRow('nameNotConfirmed', `"${name}" does not exist, and creating it was not confirmed`, { name });
  }
  const scope = kind.scope(boardId);
  const table = () => tenantDb(trx, tenant).table(kind.table);
  const rows = () => table().where(scope);
  const find = async (): Promise<string | undefined> =>
    (await rows().whereRaw('lower(??) = lower(?)', [kind.name, name]).orderBy(kind.id).first(kind.id))?.[kind.id];

  const existing = await find();
  if (existing) return existing;
  const board = await loadBoard(trx, tenant, boardId);
  if (!board) return failRow('referenceMissing', 'A referenced client, contact, board, status, priority, category, team, or user was not found. Refresh reference data and try again.');
  kind.assertBoardAllows(board, name);
  if (!await access.can(...kind.permission)) {
    failRow('createNotPermitted', `You do not have permission to create "${name}". The row was not imported.`, { name });
  }
  // Another import may be creating the same name, or taking the same place in the order. Priorities
  // belong to the whole tenant, so the lock covers the rows the name is looked up in, not the board.
  await trx.raw('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`ticket-import:${tenant}:${kindName}:${JSON.stringify(scope)}`]);
  const meanwhile = await find();
  if (meanwhile) return meanwhile;
  const id = randomUUID();
  await table().insert({
    tenant, [kind.id]: id, [kind.name]: name, ...scope, ...await kind.values(rows), created_by: user.user_id, created_at: new Date(),
  });
  return id;
}
