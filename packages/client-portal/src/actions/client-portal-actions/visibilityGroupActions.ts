'use server';

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { hasPermission, withAuth } from '@alga-psa/auth';
import { revalidatePath } from 'next/cache';
import type { IBoard, IUserWithRoles } from '@alga-psa/types';
import { z } from 'zod';
import type { Knex } from 'knex';
import {
  actionError,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

const visibilityGroupSchema = z.object({
  name: z.string().trim().min(1, 'Group name is required'),
  description: z.string().trim().nullable().optional(),
  ticketScope: z.enum(['client', 'contact']).default('client'),
  assetScope: z.enum(['client', 'contact']).default('client'),
  projectScope: z.enum(['client', 'contact']).default('client'),
  serviceRequestScope: z.enum(['client', 'contact', 'group']).default('contact'),
  boardIds: z.array(z.string().guid()).default([]),
  clientId: z.string().guid().optional(),
  contactId: z.string().guid().optional()
});

const visibilityAssignmentSchema = z.object({
  contactId: z.string().guid(),
  groupId: z.string().guid().nullable()
});

const visibilityGroupIdSchema = z.object({
  groupId: z.string().guid()
});

type GroupManagementScope = {
  clientId: string;
};

type VisibilityGroup = {
  group_id: string;
  client_id: string;
  name: string;
  description: string | null;
  ticket_scope: 'client' | 'contact';
  asset_scope: 'client' | 'contact';
  project_scope: 'client' | 'contact';
  service_request_scope: 'client' | 'contact' | 'group';
  board_ids: string[];
  board_count: number;
  assigned_contact_count: number;
};

type VisibilityGroupBoard = Pick<IBoard, 'board_id' | 'board_name' | 'is_default'>;

type VisibilityGroupDetail = VisibilityGroup & {
  boards: VisibilityGroupBoard[];
};

type VisibilityContact = {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  is_client_admin: boolean | null;
  portal_visibility_group_id: string | null;
};

export type DeleteClientPortalVisibilityGroupResult =
  | { ok: true }
  | {
      ok: false;
      code: 'ASSIGNED_TO_CONTACTS' | 'NOT_FOUND';
    };

type ClientPortalVisibilityGroupActionError = ActionMessageError | ActionPermissionError;

function visibilityGroupActionErrorFrom(error: unknown): ClientPortalVisibilityGroupActionError | null {
  if (error instanceof z.ZodError) {
    return actionError('Please check the visibility group details and try again.', 'client-portal:errors.visibilityGroups.checkDetails');
  }

  if (error instanceof Error) {
    if (error.message.startsWith('Permission denied')) {
      return permissionError(error.message);
    }

    switch (error.message) {
      case 'One or more boards are invalid for this tenant':
        return actionError('One or more selected boards are no longer available. Please refresh and try again.', 'client-portal:errors.visibilityGroups.boardsUnavailable');
      case 'Contact not found':
        return actionError('Contact not found. It may have been deleted. Please refresh and try again.', 'client-portal:errors.visibilityGroups.contactNotFound');
      case 'Cannot manage visibility groups for another client':
        return permissionError('Permission denied: Cannot manage visibility groups for another client', 'client-portal:errors.visibilityGroups.otherClient');
      case 'A target client or contact is required':
        return actionError('Select a client or contact before managing visibility groups.', 'client-portal:errors.visibilityGroups.selectClientOrContact');
      case 'Visibility group not found':
        return actionError('Visibility group not found. It may have been deleted. Please refresh and try again.', 'client-portal:errors.visibilityGroups.groupNotFound');
      case 'Assigned visibility group is invalid for this contact':
        return actionError('The selected visibility group is not valid for this contact. Please refresh and try again.', 'client-portal:errors.visibilityGroups.groupNotValidForContact');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required visibility group field: ${dbError.column}.`,
          'client-portal:errors.visibilityGroups.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError(
          'Missing required visibility group field.',
          'client-portal:errors.visibilityGroups.missingField',
        );
  }
  if (dbError?.code === '23503') {
    return actionError('One of the selected visibility group records is no longer valid. Please refresh and try again.', 'client-portal:errors.visibilityGroups.recordInvalid');
  }
  if (dbError?.code === '23505') {
    return actionError('A visibility group with these details already exists for this client.', 'client-portal:errors.visibilityGroups.duplicate');
  }
  if (dbError?.code === '23514' || dbError?.code === '22P02') {
    return actionError('Invalid visibility group data provided. Please check the group details and selected boards.', 'client-portal:errors.visibilityGroups.invalidData');
  }

  return null;
}

function uniqueItems<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

function toInt(value: unknown): number {
  const parsed = Number(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

async function ensureBoardsAreActiveInTenant(
  trx: Knex.Transaction,
  tenant: string,
  boardIds: string[]
) {
  if (!boardIds.length) {
    return;
  }

  const rows = await tenantDb(trx, tenant).table('boards')
    .where('is_inactive', false)
    .whereIn('board_id', boardIds)
    .select('board_id');

  const existing = rows.map((row) => row.board_id);
  const missing = boardIds.filter((boardId) => !existing.includes(boardId));

  if (missing.length > 0) {
    throw new Error('One or more boards are invalid for this tenant');
  }
}

async function ensureBoardsAreActiveOrAlreadyAssignedToGroup(
  trx: Knex.Transaction,
  tenant: string,
  groupId: string,
  boardIds: string[]
) {
  if (!boardIds.length) {
    return;
  }

  const activeRows = await tenantDb(trx, tenant).table('boards')
    .where('is_inactive', false)
    .whereIn('board_id', boardIds)
    .select('board_id');

  const existingMembershipRows = await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
    .where({ group_id: groupId })
    .whereIn('board_id', boardIds)
    .select('board_id');

  const allowedBoardIds = new Set<string>([
    ...activeRows.map((row) => row.board_id),
    ...existingMembershipRows.map((row) => row.board_id),
  ]);
  const missing = boardIds.filter((boardId) => !allowedBoardIds.has(boardId));

  if (missing.length > 0) {
    throw new Error('One or more boards are invalid for this tenant');
  }
}

async function resolveManagementScope(
  trx: Knex.Transaction,
  tenant: string,
  user: IUserWithRoles,
  targetClientId?: string,
  targetContactId?: string
): Promise<GroupManagementScope> {
  if (user.user_type === 'client' && user.contact_id) {
    const actorContact = await tenantDb(trx, tenant).table('contacts')
      .where({
        contact_name_id: user.contact_id
      })
      .select('client_id', 'is_client_admin')
      .first();

    if (!actorContact?.is_client_admin || !actorContact.client_id) {
      throw new Error('Permission denied: Client portal admin access is required');
    }

    const managedClientId = actorContact.client_id;

    if (targetContactId) {
      const targetContact = await tenantDb(trx, tenant).table('contacts')
        .where({
          contact_name_id: targetContactId
        })
        .select('client_id')
        .first();

      if (!targetContact?.client_id) {
        throw new Error('Contact not found');
      }

      if (targetContact.client_id !== managedClientId) {
        throw new Error('Cannot manage visibility groups for another client');
      }
    }

    if (targetClientId && targetClientId !== managedClientId) {
      throw new Error('Cannot manage visibility groups for another client');
    }

    return { clientId: managedClientId };
  }

  const canManage = await hasPermission(user, 'contact', 'update', trx);
  if (!canManage) {
    throw new Error('Permission denied: Cannot manage contacts');
  }

  let scopeClientId: string | null = targetClientId || null;

  if (targetContactId) {
    const targetContact = await tenantDb(trx, tenant).table('contacts')
      .where({
        contact_name_id: targetContactId
      })
      .select('client_id')
      .first();

    if (!targetContact?.client_id) {
      throw new Error('Contact not found');
    }

    if (!scopeClientId) {
      scopeClientId = targetContact.client_id;
    } else if (scopeClientId !== targetContact.client_id) {
      throw new Error('Cannot manage visibility groups for another client');
    }
  }

  if (!scopeClientId) {
    throw new Error('A target client or contact is required');
  }

  return { clientId: scopeClientId };
}

export const getClientPortalVisibilityGroups = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: { tenant: string },
  targetContactId?: string,
  targetClientId?: string
): Promise<VisibilityGroup[] | ClientPortalVisibilityGroupActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const { clientId } = await resolveManagementScope(trx, tenant, currentUser, targetClientId, targetContactId);

      const groups = await tenantDb(trx, tenant).table('client_portal_visibility_groups')
        .where({
          client_id: clientId
        })
        .select('group_id', 'client_id', 'name', 'description', 'ticket_scope', 'asset_scope', 'project_scope', 'service_request_scope')
        .orderBy('name');

      const boardCounts = groups.length
        ? await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
          .whereIn('group_id', groups.map((group) => group.group_id))
          .select('group_id')
          .count('board_id as board_count')
          .groupBy('group_id')
        : [];

      const assignmentCounts = groups.length
        ? await tenantDb(trx, tenant).table('contacts')
          .whereIn('portal_visibility_group_id', groups.map((group) => group.group_id))
          .select('portal_visibility_group_id')
          .count('contact_name_id as assigned_contact_count')
          .groupBy('portal_visibility_group_id')
        : [];

      const boardCountRows = boardCounts as Array<{ group_id: string; board_count: string | number }>;
      const assignmentCountRows = assignmentCounts as Array<{
        portal_visibility_group_id: string | null;
        assigned_contact_count: string | number;
      }>;

      const boardCountMap = new Map<string, number>(
        boardCountRows.map((row) => [
          row.group_id,
          toInt(row.board_count)
        ])
      );
      const assignmentCountMap = new Map<string, number>(
        assignmentCountRows.map((row) => [
          String(row.portal_visibility_group_id),
          toInt(row.assigned_contact_count)
        ])
      );

      return groups.map((group) => ({
        ...group,
        board_ids: [],
        board_count: boardCountMap.get(group.group_id) || 0,
        assigned_contact_count: assignmentCountMap.get(group.group_id) || 0
      }));
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getClientPortalVisibilityGroup = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: { tenant: string },
  groupId: string,
  targetContactId?: string,
  targetClientId?: string
): Promise<VisibilityGroupDetail | null | ClientPortalVisibilityGroupActionError> => {
  try {
    visibilityGroupIdSchema.parse({ groupId });
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const { clientId } = await resolveManagementScope(trx, tenant, currentUser, targetClientId, targetContactId);

      const group = await tenantDb(trx, tenant).table('client_portal_visibility_groups')
        .where({
          client_id: clientId,
          group_id: groupId
        })
        .first<VisibilityGroup>();

      if (!group) {
        return null;
      }

      const scopedDb = tenantDb(trx, tenant);
      const boardRowsQuery = scopedDb.table('client_portal_visibility_group_boards as cvgb');
      scopedDb.tenantJoin(boardRowsQuery, 'boards', 'boards.board_id', 'cvgb.board_id');

      const boardRows = await boardRowsQuery
        .where({
          'cvgb.group_id': groupId
        })
        .select('boards.board_id', 'boards.board_name', 'boards.is_default') as VisibilityGroupBoard[];

      const boardCountRows = await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
        .where({ group_id: groupId })
        .count('* as board_count')
        .first();

      const assignmentCountRows = await tenantDb(trx, tenant).table('contacts')
        .where({
          portal_visibility_group_id: groupId
        })
        .count('* as assigned_contact_count')
        .first();

      return {
        ...group,
        board_ids: boardRows
          .map((board) => board.board_id)
          .filter((boardId): boardId is string => Boolean(boardId)),
        board_count: Number(boardCountRows?.board_count || 0),
        assigned_contact_count: Number(assignmentCountRows?.assigned_contact_count || 0),
        boards: boardRows
      };
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getClientPortalVisibilityGroupBoards = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: { tenant: string },
  targetContactId?: string,
  targetClientId?: string
): Promise<IBoard[] | ClientPortalVisibilityGroupActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      await resolveManagementScope(trx, tenant, currentUser, targetClientId, targetContactId);

      return tenantDb(trx, tenant).table('boards')
        .where('is_inactive', false)
        .select('board_id', 'board_name');
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const getClientPortalVisibilityContacts = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: { tenant: string },
  targetClientId?: string
): Promise<VisibilityContact[] | ClientPortalVisibilityGroupActionError> => {
  try {
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const { clientId } = await resolveManagementScope(trx, tenant, currentUser, targetClientId);

      return tenantDb(trx, tenant).table('contacts')
        .where({
          client_id: clientId
        })
        .select('contact_name_id', 'full_name', 'email', 'is_client_admin', 'portal_visibility_group_id')
        .orderBy('full_name');
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const createClientPortalVisibilityGroup = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: { tenant: string },
  input: z.input<typeof visibilityGroupSchema>
): Promise<{ group_id: string } | ClientPortalVisibilityGroupActionError> => {
  try {
    const payload = visibilityGroupSchema.parse(input);
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const { clientId } = await resolveManagementScope(
        trx,
        tenant,
        currentUser,
        payload.clientId,
        payload.contactId
      );

      const boardIds = uniqueItems(payload.boardIds);
      await ensureBoardsAreActiveInTenant(trx, tenant, boardIds);

      const [group] = await tenantDb(trx, tenant).table('client_portal_visibility_groups')
        .insert({
          tenant,
          client_id: clientId,
          name: payload.name,
          description: payload.description,
          ticket_scope: payload.ticketScope,
          asset_scope: payload.assetScope,
          project_scope: payload.projectScope,
          service_request_scope: payload.serviceRequestScope
        })
        .returning('group_id');

      if (!group?.group_id) {
        throw new Error('Visibility group insert completed without returning a group ID.');
      }

      if (boardIds.length > 0) {
        await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
          .insert(boardIds.map((boardId) => ({
            tenant,
            group_id: group.group_id,
            board_id: boardId
          })));
      }

      revalidatePath('/client-portal/client-settings?tab=visibility-groups');

      return { group_id: group.group_id };
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const updateClientPortalVisibilityGroup = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: { tenant: string },
  groupId: string,
  input: Omit<z.input<typeof visibilityGroupSchema>, 'clientId' | 'contactId'>
): Promise<void | ClientPortalVisibilityGroupActionError> => {
  try {
    visibilityGroupIdSchema.parse({ groupId });
    const payload = visibilityGroupSchema
      .omit({ clientId: true, contactId: true })
      .parse(input);

    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const { clientId } = await resolveManagementScope(trx, tenant, currentUser);
      const boardIds = uniqueItems(payload.boardIds);
      await ensureBoardsAreActiveOrAlreadyAssignedToGroup(trx, tenant, groupId, boardIds);

      const existing = await tenantDb(trx, tenant).table('client_portal_visibility_groups')
        .where({ group_id: groupId, client_id: clientId })
        .first('group_id');

      if (!existing) {
        throw new Error('Visibility group not found');
      }

      await tenantDb(trx, tenant).table('client_portal_visibility_groups')
        .where({ group_id: groupId })
        .update({
          name: payload.name,
          description: payload.description,
          ...(input.ticketScope !== undefined ? { ticket_scope: payload.ticketScope } : {}),
          // Omitted scopes are left alone: the schema default must not reset a
          // stored 'contact' scope when an older caller saves without them.
          ...(input.assetScope !== undefined ? { asset_scope: payload.assetScope } : {}),
          ...(input.projectScope !== undefined ? { project_scope: payload.projectScope } : {}),
          ...(input.serviceRequestScope !== undefined ? { service_request_scope: payload.serviceRequestScope } : {}),
          updated_at: new Date().toISOString()
        });

      await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
        .where({ group_id: groupId })
        .delete();

      if (boardIds.length > 0) {
        await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
          .insert(boardIds.map((boardId) => ({
            tenant,
            group_id: groupId,
            board_id: boardId
          })));
      }

      revalidatePath('/client-portal/client-settings?tab=visibility-groups');
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const deleteClientPortalVisibilityGroup = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: { tenant: string },
  groupId: string
): Promise<DeleteClientPortalVisibilityGroupResult | ClientPortalVisibilityGroupActionError> => {
  try {
    visibilityGroupIdSchema.parse({ groupId });
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const { clientId } = await resolveManagementScope(trx, tenant, currentUser);

      const existing = await tenantDb(trx, tenant).table('client_portal_visibility_groups')
        .where({ client_id: clientId, group_id: groupId })
        .first();

      if (!existing) {
        return { ok: false, code: 'NOT_FOUND' };
      }

      const assignedCount = await tenantDb(trx, tenant).table('contacts')
        .where({
          client_id: clientId,
          portal_visibility_group_id: groupId
        })
        .count('contact_name_id as count')
        .first();

      if (toInt(assignedCount?.count) > 0) {
        return { ok: false, code: 'ASSIGNED_TO_CONTACTS' };
      }

      await tenantDb(trx, tenant).table('client_portal_visibility_group_boards')
        .where({ group_id: groupId })
        .delete();

      await tenantDb(trx, tenant).table('client_portal_visibility_groups')
        .where({ group_id: groupId })
        .delete();

      revalidatePath('/client-portal/client-settings?tab=visibility-groups');
      return { ok: true };
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});

export const assignClientPortalVisibilityGroupToContact = withAuth(async (
  currentUser: IUserWithRoles,
  { tenant }: { tenant: string },
  input: z.infer<typeof visibilityAssignmentSchema>
): Promise<void | ClientPortalVisibilityGroupActionError> => {
  try {
    const { contactId, groupId } = visibilityAssignmentSchema.parse(input);
    const { knex } = await createTenantKnex();

    return await withTransaction(knex, async (trx: Knex.Transaction) => {
      const contact = await tenantDb(trx, tenant).table('contacts')
        .where({
          contact_name_id: contactId
        })
        .first('client_id');

      if (!contact?.client_id) {
        throw new Error('Contact not found');
      }

      const { clientId } = await resolveManagementScope(trx, tenant, currentUser, contact.client_id, contactId);

      if (groupId) {
        const group = await tenantDb(trx, tenant).table('client_portal_visibility_groups')
          .where({
            group_id: groupId,
            client_id: clientId
          })
          .first('group_id');

        if (!group) {
          throw new Error('Assigned visibility group is invalid for this contact');
        }
      }

      await tenantDb(trx, tenant).table('contacts')
        .where({ contact_name_id: contactId })
        .update({
          portal_visibility_group_id: groupId,
          updated_at: new Date().toISOString()
        });

      revalidatePath('/client-portal/client-settings?tab=visibility-groups');
    });
  } catch (error) {
    const expected = visibilityGroupActionErrorFrom(error);
    if (expected) {
      return expected;
    }
    throw error;
  }
});
