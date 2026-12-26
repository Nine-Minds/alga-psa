'use server';

/**
 * Escalation Manager Actions
 *
 * Server actions for managing escalation manager configurations.
 * Escalation managers are assigned per board and escalation level (1, 2, or 3).
 * When a ticket reaches an escalation level, the configured manager is:
 * 1. Added as an additional resource on the ticket
 * 2. Notified via in-app and/or email
 */

import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import { withAuth, hasPermission } from '@alga-psa/auth';
import { Knex } from 'knex';
import {
  IEscalationManager,
  IEscalationManagerInput,
  IEscalationManagerWithUser,
  IBoardEscalationConfig,
  SlaNotificationChannel
} from '../types';
import type { IUserWithRoles } from '@alga-psa/types';
import {
  actionError,
  isAuthorizationThrow,
  permissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { slaPermissionError } from './slaActionErrors';

type EscalationManagerActionError = ActionMessageError | ActionPermissionError;

function escalationManagerActionErrorFrom(error: unknown): EscalationManagerActionError | null {
  if (error && typeof error === 'object') {
    const candidate = error as { actionError?: unknown; permissionError?: unknown };
    if (typeof candidate.permissionError === 'string') {
      return permissionError(candidate.permissionError);
    }
    if (typeof candidate.actionError === 'string') {
      return actionError(candidate.actionError);
    }
  }

  if (error instanceof Error) {
    const message = error.message;
    if (
      isAuthorizationThrow(error) ||
      message.startsWith('Unauthorized')
    ) {
      return permissionError(message);
    }
    if (/^Board .+ not found$/.test(message)) {
      return actionError('Board not found. It may have been deleted. Please refresh and try again.', 'msp/settings:errors.escalation.boardNotFound');
    }
    if (/^User .+ not found$/.test(message)) {
      return actionError('Selected escalation manager user not found. Please refresh and choose another user.', 'msp/settings:errors.escalation.userNotFound');
    }
    if (/^Escalation manager configuration .+ not found$/.test(message)) {
      return actionError('Escalation manager configuration not found. It may have already been deleted.', 'msp/settings:errors.escalation.configNotFound');
    }
  }

  const dbError = error as { code?: string; column?: string };
  if (dbError?.code === '22P02') {
    return actionError('One of the selected escalation manager records is invalid. Please refresh and try again.', 'msp/settings:errors.escalation.recordInvalid');
  }
  if (dbError?.code === '23502') {
    return dbError.column
      ? actionError(
          `Missing required escalation manager field: ${dbError.column}.`,
          'msp/settings:errors.escalation.missingFieldNamed',
          { field: dbError.column },
        )
      : actionError('Missing required escalation manager field.', 'msp/settings:errors.escalation.missingField');
  }
  if (dbError?.code === '23503') {
    return actionError('The selected board or user no longer exists. Please refresh and try again.', 'msp/settings:errors.escalation.referenceMissing');
  }
  if (dbError?.code === '23505') {
    return actionError('An escalation manager is already configured for this board and level.', 'msp/settings:errors.escalation.duplicate');
  }

  return null;
}

/**
 * Every action runs this before any other query. The internal-user check holds
 * even if a client role or permission row is misconfigured.
 */
async function escalationPermissionDenied(
  user: IUserWithRoles,
  action: 'read' | 'update',
  trx: Knex.Transaction
): Promise<ActionPermissionError | null> {
  if (user.user_type === 'internal' && await hasPermission(user, 'sla_policy', action, trx)) {
    return null;
  }
  return slaPermissionError(action === 'read' ? 'view' : 'update');
}

/**
 * Only an active internal user of the tenant can be an escalation manager. Any
 * other ID gets the same "not found" error, so the response does not reveal why.
 */
async function assertEligibleManager(scopedDb: ReturnType<typeof tenantDb>, userId: string): Promise<void> {
  const manager = await scopedDb.table('users')
    .where({ user_id: userId, user_type: 'internal', is_inactive: false })
    .first();

  if (!manager) {
    throw new Error(`User ${userId} not found`);
  }
}

// ============================================================================
// Escalation Manager CRUD Operations
// ============================================================================

/**
 * Get all escalation manager configurations for the current tenant.
 */
export const getEscalationManagers = withAuth(async (user, { tenant }): Promise<IEscalationManagerWithUser[] | EscalationManagerActionError> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      const denied = await escalationPermissionDenied(user, 'read', trx);
      if (denied) return denied;

      const scopedDb = tenantDb(trx, tenant);
      const configsQuery = scopedDb.table<any>('escalation_managers as em');
      scopedDb.tenantJoin(configsQuery, 'users as u', 'em.manager_user_id', 'u.user_id', { type: 'left' });

      const configs = await configsQuery
        .select(
          'em.*',
          'u.first_name as manager_first_name',
          'u.last_name as manager_last_name',
          'u.email as manager_email'
        )
        .orderBy(['em.board_id', 'em.escalation_level']);

      return configs as IEscalationManagerWithUser[];
    } catch (error) {
      const expected = escalationManagerActionErrorFrom(error);
      if (expected) return expected;
      console.error(`Error fetching escalation managers for tenant ${tenant}:`, error);
      throw error;
    }
  });
});

/**
 * Get escalation manager configurations for a specific board.
 */
export const getEscalationManagersForBoard = withAuth(async (
  user,
  { tenant },
  boardId: string
): Promise<IEscalationManagerWithUser[] | EscalationManagerActionError> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      const denied = await escalationPermissionDenied(user, 'read', trx);
      if (denied) return denied;

      const scopedDb = tenantDb(trx, tenant);
      const configsQuery = scopedDb.table<any>('escalation_managers as em');
      scopedDb.tenantJoin(configsQuery, 'users as u', 'em.manager_user_id', 'u.user_id', { type: 'left' });

      const configs = await configsQuery
        .where('em.board_id', boardId)
        .select(
          'em.*',
          'u.first_name as manager_first_name',
          'u.last_name as manager_last_name',
          'u.email as manager_email'
        )
        .orderBy('em.escalation_level');

      return configs as IEscalationManagerWithUser[];
    } catch (error) {
      const expected = escalationManagerActionErrorFrom(error);
      if (expected) return expected;
      console.error(`Error fetching escalation managers for board ${boardId}, tenant ${tenant}:`, error);
      throw error;
    }
  });
});

/**
 * Get the escalation manager for a specific board and level.
 */
export const getEscalationManagerForLevel = withAuth(async (
  user,
  { tenant },
  boardId: string,
  level: 1 | 2 | 3
): Promise<IEscalationManagerWithUser | null | EscalationManagerActionError> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      const denied = await escalationPermissionDenied(user, 'read', trx);
      if (denied) return denied;

      const scopedDb = tenantDb(trx, tenant);
      const configQuery = scopedDb.table<any>('escalation_managers as em');
      scopedDb.tenantJoin(configQuery, 'users as u', 'em.manager_user_id', 'u.user_id', { type: 'left' });

      const config = await configQuery
        .where('em.board_id', boardId)
        .where('em.escalation_level', level)
        .select(
          'em.*',
          'u.first_name as manager_first_name',
          'u.last_name as manager_last_name',
          'u.email as manager_email'
        )
        .first();

      return config || null;
    } catch (error) {
      const expected = escalationManagerActionErrorFrom(error);
      if (expected) return expected;
      console.error(`Error fetching escalation manager for board ${boardId}, level ${level}, tenant ${tenant}:`, error);
      throw error;
    }
  });
});

/**
 * Set or update an escalation manager for a board and level.
 * If manager_user_id is null, removes the configuration.
 */
export const setEscalationManager = withAuth(async (
  user,
  { tenant },
  input: IEscalationManagerInput
): Promise<IEscalationManager | null | EscalationManagerActionError> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      const denied = await escalationPermissionDenied(user, 'update', trx);
      if (denied) return denied;

      const scopedDb = tenantDb(trx, tenant);

      // Verify board exists
      const board = await scopedDb.table('boards')
        .where({ board_id: input.board_id })
        .first();

      if (!board) {
        throw new Error(`Board ${input.board_id} not found`);
      }

      if (input.manager_user_id) {
        await assertEligibleManager(scopedDb, input.manager_user_id);
      }

      // Check if config exists
      const existing = await scopedDb.table('escalation_managers')
        .where({
          board_id: input.board_id,
          escalation_level: input.escalation_level
        })
        .first();

      // If removing manager (null user_id), delete the config
      if (!input.manager_user_id) {
        if (existing) {
          await scopedDb.table('escalation_managers')
            .where({
              config_id: existing.config_id
            })
            .delete();
        }
        return null;
      }

      const notifyVia = input.notify_via || ['in_app', 'email'];

      if (existing) {
        // Update existing config
        const [updated] = await scopedDb.table('escalation_managers')
          .where({
            config_id: existing.config_id
          })
          .update({
            manager_user_id: input.manager_user_id,
            notify_via: notifyVia,
            updated_at: trx.fn.now()
          })
          .returning('*');

        return updated as IEscalationManager;
      } else {
        // Insert new config
        const [inserted] = await scopedDb.table('escalation_managers')
          .insert({
            config_id: crypto.randomUUID(),
            tenant,
            board_id: input.board_id,
            escalation_level: input.escalation_level,
            manager_user_id: input.manager_user_id,
            notify_via: notifyVia,
            created_at: trx.fn.now(),
            updated_at: trx.fn.now()
          })
          .returning('*');

        return inserted as IEscalationManager;
      }
    } catch (error) {
      const expected = escalationManagerActionErrorFrom(error);
      if (expected) return expected;
      console.error(`Error setting escalation manager for board ${input.board_id}, level ${input.escalation_level}:`, error);
      throw error;
    }
  });
});

/**
 * Delete an escalation manager configuration by ID.
 */
export const deleteEscalationManager = withAuth(async (
  user,
  { tenant },
  configId: string
): Promise<void | EscalationManagerActionError> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      const denied = await escalationPermissionDenied(user, 'update', trx);
      if (denied) return denied;

      const deleted = await tenantDb(trx, tenant).table('escalation_managers')
        .where({ config_id: configId })
        .delete();

      if (!deleted) {
        throw new Error(`Escalation manager configuration ${configId} not found`);
      }
    } catch (error) {
      const expected = escalationManagerActionErrorFrom(error);
      if (expected) return expected;
      console.error(`Error deleting escalation manager ${configId}, tenant ${tenant}:`, error);
      throw error;
    }
  });
});

/**
 * Get escalation configurations for all boards (for admin UI).
 * Returns a list of boards with their escalation manager configurations.
 */
export const getBoardEscalationConfigs = withAuth(async (user, { tenant }): Promise<IBoardEscalationConfig[] | EscalationManagerActionError> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      const denied = await escalationPermissionDenied(user, 'read', trx);
      if (denied) return denied;

      const scopedDb = tenantDb(trx, tenant);

      // Get all active boards
      const boards = await scopedDb.table('boards')
        .where({ is_inactive: false })
        .select('board_id', 'board_name')
        .orderBy('display_order');

      // Get all escalation configs
      const configsQuery = scopedDb.table<any>('escalation_managers as em');
      scopedDb.tenantJoin(configsQuery, 'users as u', 'em.manager_user_id', 'u.user_id', { type: 'left' });

      const configs = await configsQuery
        .select(
          'em.*',
          'u.first_name as manager_first_name',
          'u.last_name as manager_last_name',
          'u.email as manager_email'
        );

      // Map configs to boards
      const configsByBoard = new Map<string, Map<number, IEscalationManagerWithUser>>();
      for (const config of configs) {
        if (!configsByBoard.has(config.board_id)) {
          configsByBoard.set(config.board_id, new Map());
        }
        configsByBoard.get(config.board_id)!.set(config.escalation_level, config);
      }

      // Build result
      const result: IBoardEscalationConfig[] = boards.map(board => ({
        board_id: board.board_id,
        board_name: board.board_name,
        level_1: configsByBoard.get(board.board_id)?.get(1) || null,
        level_2: configsByBoard.get(board.board_id)?.get(2) || null,
        level_3: configsByBoard.get(board.board_id)?.get(3) || null
      }));

      return result;
    } catch (error) {
      const expected = escalationManagerActionErrorFrom(error);
      if (expected) return expected;
      console.error(`Error fetching board escalation configs for tenant ${tenant}:`, error);
      throw error;
    }
  });
});

/**
 * Bulk update escalation managers for a board.
 * Sets all three levels at once.
 */
export const setBoardEscalationManagers = withAuth(async (
  user,
  { tenant },
  boardId: string,
  managers: {
    level_1?: { user_id: string | null; notify_via?: SlaNotificationChannel[] };
    level_2?: { user_id: string | null; notify_via?: SlaNotificationChannel[] };
    level_3?: { user_id: string | null; notify_via?: SlaNotificationChannel[] };
  }
): Promise<void | EscalationManagerActionError> => {
  const { knex: db } = await createTenantKnex();

  return withTransaction(db, async (trx: Knex.Transaction) => {
    try {
      const denied = await escalationPermissionDenied(user, 'update', trx);
      if (denied) return denied;

      const scopedDb = tenantDb(trx, tenant);

      // Verify board exists
      const board = await scopedDb.table('boards')
        .where({ board_id: boardId })
        .first();

      if (!board) {
        throw new Error(`Board ${boardId} not found`);
      }

      // Validate every supplied manager before the first write: the catch below
      // returns its error, which commits the transaction.
      for (const config of Object.values(managers)) {
        if (config?.user_id) {
          await assertEligibleManager(scopedDb, config.user_id);
        }
      }

      // Process each level
      for (const [levelKey, config] of Object.entries(managers)) {
        if (!config) continue;

        const level = parseInt(levelKey.replace('level_', '')) as 1 | 2 | 3;

        // Check if config exists
        const existing = await scopedDb.table('escalation_managers')
          .where({ board_id: boardId, escalation_level: level })
          .first();

        if (!config.user_id) {
          // Remove config if user_id is null
          if (existing) {
            await scopedDb.table('escalation_managers')
              .where({ config_id: existing.config_id })
              .delete();
          }
        } else if (existing) {
          // Update existing
          await scopedDb.table('escalation_managers')
            .where({ config_id: existing.config_id })
            .update({
              manager_user_id: config.user_id,
              notify_via: config.notify_via || ['in_app', 'email'],
              updated_at: trx.fn.now()
            });
        } else {
          // Insert new
          await scopedDb.table('escalation_managers')
            .insert({
              config_id: crypto.randomUUID(),
              tenant,
              board_id: boardId,
              escalation_level: level,
              manager_user_id: config.user_id,
              notify_via: config.notify_via || ['in_app', 'email'],
              created_at: trx.fn.now(),
              updated_at: trx.fn.now()
            });
        }
      }
    } catch (error) {
      const expected = escalationManagerActionErrorFrom(error);
      if (expected) return expected;
      console.error(`Error setting escalation managers for board ${boardId}:`, error);
      throw error;
    }
  });
});
