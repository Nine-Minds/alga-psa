'use server';

import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createTenantKnex, tenantDb } from '@alga-psa/db';
import { z } from 'zod';
import {
  actionError,
  actionErrorFromValidationIssue,
  permissionError,
  type ActionMessageErrorShape,
  type ActionPermissionErrorShape,
} from '@alga-psa/ui/lib/errorHandling';
import {
  rmmAlertRuleConditionsSchema,
  rmmAlertRuleActionsSchema,
  rmmMaintenanceWindowRecurrenceSchema,
  normalizeRmmAlertConditions,
  compileLegacyMessagePattern,
  createCompileBudget,
  type RmmAlertPatternIssue,
  type RmmAlertRuleRow,
  type RmmMaintenanceWindowRow,
} from '@alga-psa/shared/rmm/alerts';

type ActionFailure = { success: false } & (ActionMessageErrorShape | ActionPermissionErrorShape);
type ActionResult<T> = { success: true; data: T } | ActionFailure;

function actionFailure(message: string, key: string): ActionFailure {
  return {
    success: false,
    ...(actionError(message, key) as unknown as ActionMessageErrorShape),
  };
}

function permissionFailure(message: string, key: string): ActionFailure {
  return {
    success: false,
    ...(permissionError(message, key) as unknown as ActionPermissionErrorShape),
  };
}

function validationFailure(error: z.ZodError): ActionFailure {
  const firstIssue = error.issues[0];
  const payload = firstIssue
    ? actionErrorFromValidationIssue(firstIssue)
    : actionError(
        'Check the RMM alert automation settings and try again.',
        'msp/integrations:errors.rmm.invalidInput',
      );
  return { success: false, ...(payload as unknown as ActionMessageErrorShape) };
}

const ruleInputSchema = z.object({
  integrationId: z.string().guid(),
  name: z.string().min(1).max(255),
  description: z.string().max(2000).optional(),
  isActive: z.boolean().default(true),
  conditions: rmmAlertRuleConditionsSchema,
  actions: rmmAlertRuleActionsSchema,
});

const windowInputSchema = z
  .object({
    name: z.string().min(1).max(255),
    integrationId: z.string().guid().nullable().optional(),
    clientId: z.string().guid().nullable().optional(),
    assetId: z.string().guid().nullable().optional(),
    isActive: z.boolean().default(true),
    startsAt: z.string().datetime().nullable().optional(),
    endsAt: z.string().datetime().nullable().optional(),
    recurrence: rmmMaintenanceWindowRecurrenceSchema.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    const hasOneOff = Boolean(value.startsAt && value.endsAt);
    const hasRecurrence = Boolean(value.recurrence);
    if (!hasOneOff && !hasRecurrence) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A window needs either a start/end pair or a weekly recurrence',
        params: {
          messageKey: 'msp/integrations:errors.rmm.validation.scheduleRequired',
        },
      });
    }
    if (value.startsAt && value.endsAt && new Date(value.startsAt) >= new Date(value.endsAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'startsAt must be before endsAt',
        params: {
          messageKey: 'msp/integrations:errors.rmm.validation.startBeforeEnd',
        },
      });
    }
  });

/**
 * Why evaluation would skip this rule's stored message pattern, if it would.
 * Rules past the compile budget are left unflagged.
 */
function patternIssue(
  rule: RmmAlertRuleRow,
  budget: ReturnType<typeof createCompileBudget>,
): RmmAlertPatternIssue | undefined {
  let pattern: string | undefined;
  try {
    pattern = normalizeRmmAlertConditions(rule.conditions).legacyMessagePattern;
  } catch {
    return undefined;
  }
  if (pattern === undefined) return undefined;
  const compiled = compileLegacyMessagePattern(pattern, budget);
  return compiled.ok === false && compiled.reason !== 'over_budget' ? compiled.reason : undefined;
}

// ---------------------------------------------------------------------------
// Alert rules
// ---------------------------------------------------------------------------

export const listRmmAlertRules = withAuth(
  async (user, { tenant }, input: { integrationId: string }): Promise<ActionResult<RmmAlertRuleRow[]>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'read'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.read');
    }
    const { knex } = await createTenantKnex();
    const rules = await tenantDb(knex, tenant).table('rmm_alert_rules')
      .where({ integration_id: input.integrationId })
      .orderBy('priority_order', 'asc');
    const budget = createCompileBudget();
    return {
      success: true,
      data: (rules as RmmAlertRuleRow[]).map((rule) => ({ ...rule, patternIssue: patternIssue(rule, budget) })),
    };
  }
);

export const createRmmAlertRule = withAuth(
  async (user, { tenant }, input: z.input<typeof ruleInputSchema>): Promise<ActionResult<RmmAlertRuleRow>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'update'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.update');
    }
    const parsed = ruleInputSchema.safeParse(input);
    if (!parsed.success) {
      return validationFailure(parsed.error);
    }
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);

    const integration = await db.table('rmm_integrations')
      .where({ integration_id: parsed.data.integrationId })
      .first('integration_id');
    if (!integration) {
      return actionFailure('Integration not found', 'msp/integrations:errors.rmm.integrationNotFound');
    }

    const maxOrder = await db.table('rmm_alert_rules')
      .where({ integration_id: parsed.data.integrationId })
      .max('priority_order as max_order')
      .first();

    const [rule] = await db.table('rmm_alert_rules')
      .insert({
        tenant,
        integration_id: parsed.data.integrationId,
        name: parsed.data.name,
        description: parsed.data.description ?? null,
        is_active: parsed.data.isActive,
        priority_order: Number(maxOrder?.max_order ?? -1) + 1,
        conditions: JSON.stringify(parsed.data.conditions),
        actions: JSON.stringify(parsed.data.actions),
      })
      .returning('*');
    return { success: true, data: rule as RmmAlertRuleRow };
  }
);

export const updateRmmAlertRule = withAuth(
  async (
    user,
    { tenant },
    input: { ruleId: string } & Partial<z.input<typeof ruleInputSchema>>
  ): Promise<ActionResult<RmmAlertRuleRow>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'update'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.update');
    }
    const parsed = ruleInputSchema.omit({ integrationId: true }).partial().safeParse(input);
    if (!parsed.success) {
      return validationFailure(parsed.error);
    }

    const update: Record<string, unknown> = {};
    if (parsed.data.name !== undefined) update.name = parsed.data.name;
    if (parsed.data.description !== undefined) update.description = parsed.data.description;
    if (parsed.data.isActive !== undefined) update.is_active = parsed.data.isActive;
    if (parsed.data.conditions !== undefined) update.conditions = JSON.stringify(parsed.data.conditions);
    if (parsed.data.actions !== undefined) update.actions = JSON.stringify(parsed.data.actions);
    if (Object.keys(update).length === 0) {
      return actionFailure('Nothing to update', 'msp/integrations:errors.rmm.nothingToUpdate');
    }

    const { knex } = await createTenantKnex();
    const [rule] = await tenantDb(knex, tenant).table('rmm_alert_rules')
      .where({ rule_id: input.ruleId })
      .update({ ...update, updated_at: new Date().toISOString() })
      .returning('*');
    if (!rule) {
      return actionFailure('Rule not found', 'msp/integrations:errors.rmm.ruleNotFound');
    }
    return { success: true, data: rule as RmmAlertRuleRow };
  }
);

export const deleteRmmAlertRule = withAuth(
  async (user, { tenant }, input: { ruleId: string }): Promise<ActionResult<null>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'update'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.update');
    }
    const { knex } = await createTenantKnex();
    const deleted = await tenantDb(knex, tenant).table('rmm_alert_rules')
      .where({ rule_id: input.ruleId })
      .delete();
    if (!deleted) {
      return actionFailure('Rule not found', 'msp/integrations:errors.rmm.ruleNotFound');
    }
    return { success: true, data: null };
  }
);

export const reorderRmmAlertRules = withAuth(
  async (
    user,
    { tenant },
    input: { integrationId: string; orderedRuleIds: string[] }
  ): Promise<ActionResult<null>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'update'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.update');
    }
    const { knex } = await createTenantKnex();
    await knex.transaction(async (trx) => {
      const ruleTable = tenantDb(trx, tenant).table('rmm_alert_rules');
      for (let index = 0; index < input.orderedRuleIds.length; index += 1) {
        await ruleTable
          .clone()
          .where({ integration_id: input.integrationId, rule_id: input.orderedRuleIds[index] })
          .update({ priority_order: index });
      }
    });
    return { success: true, data: null };
  }
);

// ---------------------------------------------------------------------------
// Maintenance windows
// ---------------------------------------------------------------------------

export const listRmmMaintenanceWindows = withAuth(
  async (
    user,
    { tenant },
    input?: { integrationId?: string }
  ): Promise<ActionResult<RmmMaintenanceWindowRow[]>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'read'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.read');
    }
    const { knex } = await createTenantKnex();
    let query = tenantDb(knex, tenant).table('rmm_maintenance_windows').orderBy('created_at', 'desc');
    if (input?.integrationId) {
      // A window scoped to another integration never affects this one; global
      // (integration-null) windows always show.
      query = query.andWhere((qb) =>
        qb.where('integration_id', input.integrationId!).orWhereNull('integration_id')
      );
    }
    const windows = await query;
    return { success: true, data: windows as RmmMaintenanceWindowRow[] };
  }
);

export const createRmmMaintenanceWindow = withAuth(
  async (
    user,
    { tenant },
    input: z.input<typeof windowInputSchema>
  ): Promise<ActionResult<RmmMaintenanceWindowRow>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'update'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.update');
    }
    const parsed = windowInputSchema.safeParse(input);
    if (!parsed.success) {
      return validationFailure(parsed.error);
    }
    const { knex } = await createTenantKnex();
    const [window] = await tenantDb(knex, tenant).table('rmm_maintenance_windows')
      .insert({
        tenant,
        name: parsed.data.name,
        integration_id: parsed.data.integrationId ?? null,
        client_id: parsed.data.clientId ?? null,
        asset_id: parsed.data.assetId ?? null,
        is_active: parsed.data.isActive,
        starts_at: parsed.data.startsAt ?? null,
        ends_at: parsed.data.endsAt ?? null,
        recurrence: parsed.data.recurrence ? JSON.stringify(parsed.data.recurrence) : null,
      })
      .returning('*');
    return { success: true, data: window as RmmMaintenanceWindowRow };
  }
);

export const updateRmmMaintenanceWindow = withAuth(
  async (
    user,
    { tenant },
    input: { windowId: string } & z.input<typeof windowInputSchema>
  ): Promise<ActionResult<RmmMaintenanceWindowRow>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'update'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.update');
    }
    const parsed = windowInputSchema.safeParse(input);
    if (!parsed.success) {
      return validationFailure(parsed.error);
    }
    const { knex } = await createTenantKnex();
    const [window] = await tenantDb(knex, tenant).table('rmm_maintenance_windows')
      .where({ window_id: input.windowId })
      .update({
        name: parsed.data.name,
        integration_id: parsed.data.integrationId ?? null,
        client_id: parsed.data.clientId ?? null,
        asset_id: parsed.data.assetId ?? null,
        is_active: parsed.data.isActive,
        starts_at: parsed.data.startsAt ?? null,
        ends_at: parsed.data.endsAt ?? null,
        recurrence: parsed.data.recurrence ? JSON.stringify(parsed.data.recurrence) : null,
        updated_at: new Date().toISOString(),
      })
      .returning('*');
    if (!window) {
      return actionFailure('Window not found', 'msp/integrations:errors.rmm.windowNotFound');
    }
    return { success: true, data: window as RmmMaintenanceWindowRow };
  }
);

// ---------------------------------------------------------------------------
// Form options + polling settings (settings UI support)
// ---------------------------------------------------------------------------

export interface RmmAlertRuleFormOptions {
  boards: Array<{ board_id: string; board_name: string }>;
  priorities: Array<{ priority_id: string; priority_name: string }>;
  closedStatuses: Array<{ status_id: string; name: string; board_id: string | null }>;
  users: Array<{ user_id: string; first_name: string | null; last_name: string | null; email: string }>;
  organizations: Array<{ external_organization_id: string; external_organization_name: string | null }>;
}

export const getRmmAlertRuleFormOptions = withAuth(
  async (user, { tenant }, input: { integrationId: string }): Promise<ActionResult<RmmAlertRuleFormOptions>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'read'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.read');
    }
    const { knex } = await createTenantKnex();
    const db = tenantDb(knex, tenant);
    const [boards, priorities, closedStatuses, users, organizations] = await Promise.all([
      db.table('boards').select('board_id', 'board_name').orderBy('board_name'),
      // R3/F100: a rule routes a ticket, so a project-task priority is never an option.
      db.table('priorities')
        .where({ item_type: 'ticket' })
        .select('priority_id', 'priority_name')
        .orderBy('priority_name'),
      db.table('statuses')
        .where({ status_type: 'ticket', is_closed: true })
        .select('status_id', 'name', 'board_id')
        .orderBy('order_number'),
      db.table('users')
        .where({ user_type: 'internal' })
        .andWhere((qb) => qb.where('is_inactive', false).orWhereNull('is_inactive'))
        .select('user_id', 'first_name', 'last_name', 'email')
        .orderBy('first_name'),
      db.table('rmm_organization_mappings')
        .where({ integration_id: input.integrationId })
        .select('external_organization_id', 'external_organization_name')
        .orderBy('external_organization_name'),
    ]);
    return { success: true, data: { boards, priorities, closedStatuses, users, organizations } };
  }
);

export interface RmmAlertPollingSettingsView {
  enabled: boolean;
  intervalMinutes: number;
  lastPolledAt: string | null;
}

export const getRmmAlertPollingSettings = withAuth(
  async (user, { tenant }, input: { integrationId: string }): Promise<ActionResult<RmmAlertPollingSettingsView>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'read'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.read');
    }
    const { knex } = await createTenantKnex();
    const integration = await tenantDb(knex, tenant).table('rmm_integrations')
      .where({ integration_id: input.integrationId })
      .first('settings');
    if (!integration) {
      return actionFailure('Integration not found', 'msp/integrations:errors.rmm.integrationNotFound');
    }
    const settings = typeof integration.settings === 'string' ? safeJson(integration.settings) : integration.settings;
    const polling = (settings?.alertPolling ?? {}) as Record<string, unknown>;
    const rawInterval = Number(polling.intervalMinutes);
    return {
      success: true,
      data: {
        enabled: polling.enabled !== false,
        intervalMinutes: Number.isFinite(rawInterval) ? rawInterval : 15,
        lastPolledAt: typeof polling.lastPolledAt === 'string' ? polling.lastPolledAt : null,
      },
    };
  }
);

export const updateRmmAlertPollingSettings = withAuth(
  async (
    user,
    { tenant },
    input: { integrationId: string; enabled: boolean; intervalMinutes: number }
  ): Promise<ActionResult<null>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'update'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.update');
    }
    const intervalMinutes = Math.round(Number(input.intervalMinutes));
    if (!Number.isFinite(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 60) {
      return actionFailure(
        'Poll interval must be between 5 and 60 minutes',
        'msp/integrations:errors.rmm.pollIntervalRange',
      );
    }
    const { knex } = await createTenantKnex();
    const updated = await tenantDb(knex, tenant).table('rmm_integrations')
      .where({ integration_id: input.integrationId })
      .update({
        // jsonb_set cannot create the intermediate alertPolling object, so
        // merge into it explicitly (first save would otherwise be a no-op).
        settings: knex.raw(
          `jsonb_set(
             COALESCE(settings, '{}'::jsonb),
             '{alertPolling}',
             COALESCE(settings->'alertPolling', '{}'::jsonb)
               || jsonb_build_object('enabled', ?::boolean, 'intervalMinutes', ?::int),
             true
           )`,
          [input.enabled, intervalMinutes]
        ),
        updated_at: new Date().toISOString(),
      });
    if (!updated) {
      return actionFailure('Integration not found', 'msp/integrations:errors.rmm.integrationNotFound');
    }
    return { success: true, data: null };
  }
);

function safeJson(value: string): Record<string, unknown> | null {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

export const deleteRmmMaintenanceWindow = withAuth(
  async (user, { tenant }, input: { windowId: string }): Promise<ActionResult<null>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'update'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.update');
    }
    const { knex } = await createTenantKnex();
    const deleted = await tenantDb(knex, tenant).table('rmm_maintenance_windows')
      .where({ window_id: input.windowId })
      .delete();
    if (!deleted) {
      return actionFailure('Window not found', 'msp/integrations:errors.rmm.windowNotFound');
    }
    return { success: true, data: null };
  }
);

/**
 * Resolve the rmm_integrations.integration_id for a given provider slug.
 * Used by the alert-automation settings UI when the provider-pane component
 * doesn't already have the integration_id in its loaded state.
 */
export const getRmmIntegrationIdByProvider = withAuth(
  async (user, { tenant }, input: { provider: string }): Promise<ActionResult<{ integrationId: string | null }>> => {
    if (!(await hasPermission(user as any, 'system_settings', 'read'))) {
      return permissionFailure('Permission denied', 'msp/integrations:errors.rmm.permissions.read');
    }
    const { knex } = await createTenantKnex();
    const row = await tenantDb(knex, tenant).table('rmm_integrations')
      .where({ provider: input.provider })
      .first('integration_id');
    return { success: true, data: { integrationId: row?.integration_id ?? null } };
  }
);
