'use server'

import type { IUser, IBoard, ITicketStatus, IPriority, IContact } from '@alga-psa/types';
import { getAllUsers } from '@alga-psa/user-composition/actions/userQueryActions';
import { getBoardsForOperation } from './board-actions';
import { getAllPriorities, getPrioritiesByBoardType } from '@alga-psa/reference-data/actions/priorityActions';
import { getClientById, getContactsByClient, searchClientsForPicker } from './clientLookupActions';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { Knex } from 'knex';
import { withAuth } from '@alga-psa/auth';
import { getClientContactVisibilityContext } from '../lib/clientPortalVisibility.server';

export interface TicketFormData {
  users: IUser[];
  boards: IBoard[];
  statuses: ITicketStatus[];
  priorities: IPriority[];
  contacts?: IContact[];
  selectedClient?: {
    client_id: string;
    client_name: string;
    client_type: string;
    /** The client's default contact (`properties.primary_contact_id`), if one is set. */
    default_contact_id?: string | null;
    /**
     * The client's default contact group (`properties.primary_contact_group_id`), set only when
     * no default individual is — a new ticket then addresses the group with no requester.
     */
    default_contact_group_id?: string | null;
  };
}

export const getTicketFormData = withAuth(async (_user, _ctx, prefilledClientId?: string): Promise<TicketFormData> => {
  try {
    // Fetch required data first
    const [users, boards, priorities] = await Promise.all([
      // Assignee options are internal staff only: a portal (client) user is never a valid assignee.
      getAllUsers(false, 'internal').catch(error => {
        console.error('Error fetching users:', error);
        return [];
      }),
      // Add Ticket offers the boards the caller may create tickets on, not every board they may read.
      getBoardsForOperation('create').catch(error => {
        console.error('Error fetching boards:', error);
        return [];
      }),
      getAllPriorities('ticket').catch(error => {
        console.error('Error fetching priorities:', error);
        return [];
      })
    ]);

    // Handle optional prefilled client data separately
    let selectedClient: any | null = null;
    let contacts: IContact[] = [];

    if (prefilledClientId) {
      try {
        selectedClient = await getClientById(prefilledClientId);
      } catch (error) {
        console.error('Error fetching prefilled client data:', error);
        // Continue without the prefilled data
      }
    } else {
      // Nothing to choose between: when the picker would offer exactly one active client (a co-managed
      // seat technician's own client, or a workspace with a single client), start the form on it. The
      // same scoped search the picker runs decides, so the default is always a client the user may pick.
      try {
        const { clients, total } = await searchClientsForPicker({ pageSize: 2, status: 'active' });
        if (total === 1 && clients.length === 1) {
          // Picker rows carry no properties; load the client so its default contact applies too.
          // If that load fails, still start on the client, just without its default contact.
          selectedClient = (await getClientById(clients[0].client_id).catch((error) => {
            console.error('Error loading the only available client; continuing without its default contact:', error);
            return null;
          })) ?? clients[0];
        }
      } catch (error) {
        console.error('Error resolving the only available client:', error);
      }
    }

    if (selectedClient?.client_type) {
      try {
        contacts = await getContactsByClient(selectedClient.client_id);
      } catch {
        contacts = [];
      }
    }

    return {
      users: users || [],
      boards: boards || [],
      statuses: [],
      priorities: priorities || [],
      contacts: contacts.length > 0 ? contacts : undefined,
      selectedClient: selectedClient && selectedClient.client_type ? {
        client_id: selectedClient.client_id,
        client_name: selectedClient.client_name,
        client_type: selectedClient.client_type,
        default_contact_id: selectedClient.properties?.primary_contact_id || null,
        default_contact_group_id: selectedClient.properties?.primary_contact_id
          ? null
          : selectedClient.properties?.primary_contact_group_id || null
      } : undefined
    };
  } catch (error) {
    console.error('Error fetching ticket form data:', error);
    // Return empty data instead of throwing
    return {
      users: [],
      boards: [],
      statuses: [],
      priorities: [],
    };
  }
});

/**
 * Boards a client portal user may file tickets on, ordered with the tenant
 * default first so the picker can preselect it. Hidden and group-excluded
 * boards are already subtracted by the visibility context.
 */
async function getClientPortalBoards(
  trx: Knex.Transaction,
  tenant: string,
  userId: string
): Promise<IBoard[]> {
  const userRecord = await tenantDb(trx, tenant).table('users')
    .where({ user_id: userId })
    .first();

  if (!userRecord?.contact_id) {
    throw new Error('User not associated with a contact');
  }

  const visibility = await getClientContactVisibilityContext(trx, tenant, userRecord.contact_id);

  if (visibility.visibleBoardIds !== null && visibility.visibleBoardIds.length === 0) {
    return [];
  }

  return tenantDb(trx, tenant).table<IBoard>('boards')
    .where('is_inactive', false)
    .modify((query) => {
      if (visibility.visibleBoardIds !== null) {
        query.whereIn('board_id', visibility.visibleBoardIds);
      }
    })
    .orderBy([{ column: 'is_default', order: 'desc' }, 'display_order', 'board_name']);
}

export const getClientTicketFormData = withAuth(async (_user, { tenant }): Promise<Partial<TicketFormData>> => {
  try {
    const { knex: db } = await createTenantKnex();

    const boards = await withTransaction(db, (trx: Knex.Transaction) =>
      getClientPortalBoards(trx, tenant, _user.user_id)
    );

    const defaultBoardId = boards[0]?.board_id;
    const priorities = defaultBoardId
      ? await getPrioritiesByBoardType(defaultBoardId, 'ticket').catch((error: unknown) => {
          console.error('Error fetching priorities for default board:', error);
          return [];
        })
      : [];

    return {
      priorities,
      // Other fields are not needed for client portal ticket creation
      users: [],
      boards,
      statuses: [],
    };
  } catch (error) {
    console.error('Error fetching client ticket form data:', error);
    return {
      users: [],
      boards: [],
      statuses: [],
      priorities: [],
    };
  }
});

/** Priorities for a board the portal user picked; refuses boards outside their visible set. */
export const getClientTicketPrioritiesForBoard = withAuth(
  async (_user, { tenant }, boardId: string): Promise<IPriority[]> => {
    const { knex: db } = await createTenantKnex();
    const boards = await withTransaction(db, (trx: Knex.Transaction) =>
      getClientPortalBoards(trx, tenant, _user.user_id)
    );
    if (!boards.some((board) => board.board_id === boardId)) {
      return [];
    }
    return getPrioritiesByBoardType(boardId, 'ticket');
  }
);
