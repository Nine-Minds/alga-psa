import { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { tenantDb } from '@alga-psa/db';
import { BoardLifecycleError } from '@alga-psa/shared/lib/tickets/boardCreateCore';
import { resolveProductCode } from '@alga-psa/types';
import {
  getItilSlaConfigurationHook,
  registerItilSlaConfigurationHook,
  type ConfigureItilSlaForBoard,
} from '../lib/slaIntegrationHooks';

// ITIL SLA configuration is injected by the composition layer to avoid tickets→sla cross-package
// violation. The hook lives on `globalThis` (see `lib/slaIntegrationHooks`), because a module
// variable is not shared between the Next bundle that registers it at startup and the one that
// runs a server action (F122).
export function registerItilSlaConfiguration(fn: ConfigureItilSlaForBoard): void {
  registerItilSlaConfigurationHook(fn);
}

// The SLA policy auto-created by configureItilSlaForBoard (@alga-psa/sla) is recognised by its
// flag, never by its name: a tenant may rename it, and a tenant's own policy may carry that name
// (F125 of ee/plans/2026-11-21-itil-remediation).

/**
 * Service to manage copying ITIL standards to tenant-specific tables
 */
export class ItilStandardsService {
  /**
   * Copy ITIL standard priorities to the tenant's priorities table.
   *
   * First checks for an existing ITIL priority by `(is_from_itil_standard = true, item_type,
   * itil_priority_level)`. If none exists yet but the tenant already has a row matching
   * `(priority_name, item_type)`, the rule is: an unused priority is adopted, an in-use priority is
   * reported. A row nothing refers to (for example one left by importing standard priorities before
   * ITIL metadata propagation) is adopted in place, so ITIL board setup is idempotent without
   * violating `UNIQUE (tenant, priority_name, item_type)`. A row that tickets, board defaults,
   * templates, schedules, SLA configuration or the like use would change meaning under its flag, so
   * it is left alone and the call throws `itilPriorityNameCollision`.
   *
   * Every name is checked before any row is written, so a collision changes nothing. `excludeBoardId`
   * is the board being set up or switched: its own default priority does not count as a use, other
   * boards' defaults do.
   */
  static async copyItilPrioritiesToTenant(
    trx: Knex.Transaction,
    tenant: string,
    createdBy: string,
    excludeBoardId?: string
  ): Promise<void> {
    const db = tenantDb(trx, tenant);

    // Get ITIL standard priorities from reference table
    const itilPriorities = await db.table('standard_priorities')
      .where('is_itil_standard', true)
      .select('*');

    console.log(`[ItilStandardsService] Found ${itilPriorities.length} ITIL priorities in standard_priorities for tenant ${tenant}`);

    if (itilPriorities.length === 0) {
      console.warn('[ItilStandardsService] No ITIL priorities found in standard_priorities table. ITIL configuration may be incomplete.');
      return;
    }

    // Pass 1: decide every row; throw on the first in-use name before anything is written.
    const toAdopt: Array<{ priorityId: string; priorityName: string; level: number }> = [];
    const toInsert: any[] = [];

    for (const stdPriority of itilPriorities) {
      const existing = await db.table('priorities')
        .where('is_from_itil_standard', true)
        .where('item_type', stdPriority.item_type)
        .where('itil_priority_level', stdPriority.itil_priority_level)
        .first();

      if (existing) {
        console.log(`[ItilStandardsService] ITIL priority level ${stdPriority.itil_priority_level} already exists for tenant ${tenant}`);
        continue;
      }

      const existingByName = await db.table('priorities')
        .where('priority_name', stdPriority.priority_name)
        .where('item_type', stdPriority.item_type)
        .first('priority_id', 'priority_name');

      if (existingByName) {
        if (await this.isPriorityInUse(trx, tenant, existingByName.priority_id, excludeBoardId)) {
          throw new BoardLifecycleError(
            `Cannot add the ITIL priority ‘${stdPriority.priority_name}’: a priority of this tenant already uses that name. Rename ‘${existingByName.priority_name}’ and try again.`,
            'features/tickets:errors.board.itilPriorityNameCollision',
            { priority: existingByName.priority_name }
          );
        }
        toAdopt.push({
          priorityId: existingByName.priority_id,
          priorityName: existingByName.priority_name,
          level: stdPriority.itil_priority_level,
        });
        continue;
      }

      toInsert.push(stdPriority);
    }

    // Pass 2: write.
    for (const adopt of toAdopt) {
      console.log(`[ItilStandardsService] Adopting unused priority "${adopt.priorityName}" (${adopt.priorityId}) as ITIL level ${adopt.level} for tenant ${tenant}`);
      await db.table('priorities')
        .where('priority_id', adopt.priorityId)
        .update({
          is_from_itil_standard: true,
          itil_priority_level: adopt.level,
          updated_at: trx.fn.now()
        });
    }

    for (const stdPriority of toInsert) {
      const newPriorityId = uuidv4();
      console.log(`[ItilStandardsService] Inserting ITIL priority "${stdPriority.priority_name}" (${newPriorityId}) for tenant ${tenant}`);
      await db.table('priorities').insert({
        priority_id: newPriorityId,
        tenant: tenant,
        priority_name: stdPriority.priority_name,
        color: stdPriority.color,
        order_number: stdPriority.order_number,
        is_from_itil_standard: true,
        itil_priority_level: stdPriority.itil_priority_level,
        item_type: stdPriority.item_type,
        created_by: createdBy,
        created_at: trx.fn.now(),
        updated_at: trx.fn.now()
      });
    }

    console.log(`[ItilStandardsService] Completed copying ITIL priorities for tenant ${tenant}`);
  }

  /**
   * Whether anything in the tenant refers to this priority by id. Every read is tenant-scoped and
   * runs in the caller's transaction. JSON columns are matched on the id's text, which is portable
   * and covers every shape (override objects, filter arrays, nested predicates); the id is a UUID,
   * so a stray match can only err toward "in use".
   *
   * Not counted, on purpose: `board_close_rules.required_fields` (field names, not ids),
   * `sla_organization_obligations.priority_id` (historical snapshot),
   * `co_managed_sla_priority_mappings.customer_priority_id` (a priority of the customer's tenant),
   * and `project_tasks` / `project_template_tasks.priority_id` (project_task priorities; the ITIL set
   * is ticket-only, and the adopted row must match `item_type`).
   *
   * Checked and found to hold no ticket-priority id: `inbound_email_rules`, `rmm_alert_rules`
   * (`priority_order` is a sort key), `co_managed_seat_arrangements.handoff_defaults`,
   * `webhooks.event_filter`, `service_request_answer_mappings`, the text `priority` columns of
   * notifications and workflow tasks. Not checkable: ids typed into free-form workflow definition
   * action inputs.
   */
  private static async isPriorityInUse(
    trx: Knex.Transaction,
    tenant: string,
    priorityId: string,
    excludeBoardId?: string
  ): Promise<boolean> {
    const db = tenantDb(trx, tenant);
    const idPattern = `%${priorityId}%`;

    const columnReferrers: Array<[string, string]> = [
      ['tickets', 'priority_id'],
      ['ticket_templates', 'priority_id'],
      ['recurring_ticket_definitions', 'priority_id'],
      ['inbound_ticket_defaults', 'priority_id'],
      ['sla_policy_targets', 'priority_id'],
      ['co_managed_sla_priority_mappings', 'msp_priority_id'],
      ['checklist_template_apply_rules', 'priority_id'],
      // Renewal tickets are created with these priorities.
      ['client_contracts', 'renewal_ticket_priority'],
      ['default_billing_settings', 'renewal_ticket_priority'],
    ];
    for (const [table, column] of columnReferrers) {
      if (await db.table(table).where(column, priorityId).first(column)) return true;
    }

    const boardDefault = db.table('boards').where('default_priority_id', priorityId);
    if (excludeBoardId) boardDefault.whereNot('board_id', excludeBoardId);
    if (await boardDefault.first('board_id')) return true;

    // JSON: {priority: {priority_id}} overrides, the checklist rule predicate tree, notification filters.
    const jsonReferrers: Array<[string, string]> = [
      ['recurring_ticket_definitions', 'overrides'],
      ['recurring_ticket_definition_clients', 'overrides'],
      ['checklist_template_apply_rules', 'where'],
      ['board_notification_rules', 'filter_priority_ids'],
      ['list_views', 'settings'], // saved ticket filters: priorityId
      ['survey_triggers', 'trigger_conditions'], // ticket_closed trigger: priority list
    ];
    for (const [table, column] of jsonReferrers) {
      if (await db.table(table).whereRaw('CAST(?? AS text) LIKE ?', [column, idPattern]).first()) return true;
    }

    return false;
  }

  /**
   * Give one board its own copy of the standard ITIL category set (D9).
   *
   * A row is recognised by `standard_category_id` — the standard row it was copied from — and only
   * among the categories of this board. Nothing outside the board is read or changed, so a second
   * ITIL board gets its own full set and a tenant's own category that happens to carry a standard
   * name keeps its board, its children and its flag. Parents are inserted before their children so
   * a child always has the board's own parent.
   */
  static async copyItilCategoriesToTenant(trx: Knex.Transaction, tenant: string, createdBy: string, boardId?: string): Promise<void> {
    const db = tenantDb(trx, tenant);

    if (!boardId) {
      console.warn('[ItilStandardsService] No board given; ITIL categories are owned by a board and cannot be seeded tenant-wide.');
      return;
    }

    // Get ITIL standard categories from reference table
    const itilCategories = await db.table('standard_categories')
      .where('is_itil_standard', true)
      .select('*');

    console.log(`[ItilStandardsService] Found ${itilCategories.length} ITIL categories in standard_categories for tenant ${tenant}`);

    if (itilCategories.length === 0) {
      console.warn('[ItilStandardsService] No ITIL categories found in standard_categories table.');
      return;
    }

    // What this board already owns, keyed by the standard row it came from.
    const ownRows: Array<{ category_id: string; standard_category_id: string | null }> = await db.table('categories')
      .where({ board_id: boardId })
      .whereNotNull('standard_category_id')
      .select('category_id', 'standard_category_id');
    const byStandardId = new Map<string, string>(
      ownRows.map(row => [row.standard_category_id as string, row.category_id])
    );

    const insertCopy = async (stdCategory: { id: string; category_name: string; display_order?: number | null }, parentId: string | null) => {
      const newCategoryId = uuidv4();
      await db.table('categories').insert({
        category_id: newCategoryId,
        tenant: tenant,
        category_name: stdCategory.category_name,
        parent_category: parentId,
        board_id: boardId,
        standard_category_id: stdCategory.id,
        is_from_itil_standard: true,
        display_order: stdCategory.display_order ?? 0,
        created_by: createdBy,
        created_at: trx.fn.now()
      });
      byStandardId.set(stdCategory.id, newCategoryId);
    };

    // First pass: the board's own parents.
    for (const stdCategory of itilCategories.filter(category => !category.parent_category_uuid)) {
      if (byStandardId.has(stdCategory.id)) continue;
      console.log(`[ItilStandardsService] Inserting ITIL category "${stdCategory.category_name}" on board ${boardId} for tenant ${tenant}`);
      await insertCopy(stdCategory, null);
    }

    // Second pass: children, under this board's copy of their parent.
    for (const stdCategory of itilCategories.filter(category => category.parent_category_uuid)) {
      const parentId = byStandardId.get(stdCategory.parent_category_uuid);

      if (!parentId) {
        console.warn(`[ItilStandardsService] Could not find parent mapping for subcategory ${stdCategory.category_name}`);
        continue;
      }

      if (byStandardId.has(stdCategory.id)) continue;
      console.log(`[ItilStandardsService] Inserting ITIL subcategory "${stdCategory.category_name}" on board ${boardId} for tenant ${tenant}`);
      await insertCopy(stdCategory, parentId);
    }

    console.log(`[ItilStandardsService] Completed copying ITIL categories for board ${boardId}, tenant ${tenant}`);
  }

  /**
   * Handle ITIL configuration for a board
   * Copies necessary ITIL standards to tenant tables when ITIL is enabled
   * Also auto-creates and assigns "ITIL Standard" SLA policy when using ITIL priorities
   */
  static async handleItilConfiguration(
    trx: Knex.Transaction,
    tenant: string,
    createdBy: string,
    boardId: string,
    categoryType?: 'custom' | 'itil',
    priorityType?: 'custom' | 'itil'
  ): Promise<void> {
    // Copy ITIL priorities if priority_type is 'itil'
    if (priorityType === 'itil') {
      await this.copyItilPrioritiesToTenant(trx, tenant, createdBy, boardId);

      // SLA is a PSA-only capability. AlgaDesk tenants may use ITIL priorities for
      // ticket prioritization, but must NOT get an SLA policy auto-created — doing so
      // would generate SLA warning/breach notifications that AlgaDesk does not support.
      const tenantRow = await tenantDb(trx, tenant).table('tenants').first('product_code');
      const { productCode } = resolveProductCode(tenantRow?.product_code);

      const configureItilSlaForBoard = getItilSlaConfigurationHook();
      if (productCode === 'algadesk') {
        console.log(`[ItilStandardsService] Skipping ITIL Standard SLA auto-config for AlgaDesk tenant ${tenant}`);
      } else if (!configureItilSlaForBoard) {
        // F123: on a PSA tenant the ITIL SLA policy is part of what an ITIL board *is* (D2), so a
        // runtime with no hook registered must not quietly create a board without one.
        throw new Error(
          'ITIL board setup needs the SLA integration: call registerSlaIntegration() at startup of this runtime.'
        );
      } else {
        // Auto-create "ITIL Standard" SLA policy and assign to board
        // This creates industry-standard SLA targets for each ITIL priority level
        const slaResult = await configureItilSlaForBoard(trx, tenant, boardId);
        if (slaResult.created) {
          console.log(`[ItilStandardsService] Auto-created ITIL Standard SLA policy for board ${boardId}`);
        }
      }
    }

    // Copy ITIL categories if category_type is 'itil'
    if (categoryType === 'itil') {
      await this.copyItilCategoriesToTenant(trx, tenant, createdBy, boardId);
    }
  }

  /**
   * Remove ITIL standards from tenant if no boards use them
   * This is called when switching from ITIL to custom, and when the last ITIL
   * board is deleted — in that case the board row still exists (the delete runs
   * after this cleanup), so it is passed in `excludeBoardIds` and ignored.
   *
   * Priorities only: they are tenant-wide, so retiring them needs a tenant-wide sweep. Categories
   * belong to a board (D9) and go with it in `deleteBoard`.
   */
  static async cleanupUnusedItilStandards(trx: Knex.Transaction, tenant: string, excludeBoardIds: string[] = []): Promise<{
    prioritiesDeleted: number;
    prioritiesSkippedReason?: string;
  }> {
    const db = tenantDb(trx, tenant);
    const result = {
      prioritiesDeleted: 0,
      prioritiesSkippedReason: undefined as string | undefined
    };

    // Get count of ITIL priorities for logging
    const itilPrioritiesResult = await db.table('priorities')
      .where('is_from_itil_standard', true)
      .count('* as count')
      .first();
    const itilPrioritiesCount = Number(itilPrioritiesResult?.count || 0);

    console.log(`[ItilStandardsService.cleanup] Found ${itilPrioritiesCount} ITIL priorities for tenant ${tenant}`);

    // Check if any boards still use ITIL priorities
    const itilPriorityBoardsQuery = db.table('boards')
      .where('priority_type', 'itil')
      .count('* as count');
    if (excludeBoardIds.length > 0) {
      itilPriorityBoardsQuery.whereNotIn('board_id', excludeBoardIds);
    }
    const itilPriorityBoards = await itilPriorityBoardsQuery.first();

    const itilPriorityBoardCount = Number(itilPriorityBoards?.count || 0);
    console.log(`[ItilStandardsService.cleanup] Boards with priority_type='itil': ${itilPriorityBoardCount}`);

    if (itilPriorityBoardCount === 0) {
      // No boards use ITIL priorities - delete unused ones individually
      // Get ITIL priorities that ARE used by tickets
      const itilPriorityIds: string[] = await db.table('priorities')
        .where('is_from_itil_standard', true)
        .pluck('priority_id');
      const usedPriorityIds: string[] = itilPriorityIds.length > 0
        ? await db.table('tickets')
          .whereIn('priority_id', itilPriorityIds)
          .distinct('priority_id')
          .pluck('priority_id')
        : [];

      console.log(`[ItilStandardsService.cleanup] ITIL priorities in use by tickets: ${usedPriorityIds.length} (${usedPriorityIds.join(', ')})`);

      // Delete ITIL priorities that are NOT in use, after releasing the rows
      // that reference them (SLA targets and board defaults have hard FKs).
      const usedPriorityIdSet = new Set(usedPriorityIds);
      const deletablePriorityIds = itilPriorityIds.filter(id => !usedPriorityIdSet.has(id));

      let deleted = 0;
      if (deletablePriorityIds.length > 0) {
        await this.releaseItilPriorityReferences(trx, tenant, deletablePriorityIds);

        deleted = await db.table('priorities')
          .whereIn('priority_id', deletablePriorityIds)
          .del();
      }
      result.prioritiesDeleted = deleted;

      if (usedPriorityIds.length > 0) {
        result.prioritiesSkippedReason = `${usedPriorityIds.length} priorit${usedPriorityIds.length === 1 ? 'y' : 'ies'} still in use`;
      }

      console.log(`[ItilStandardsService.cleanup] Deleted ${deleted} unused ITIL priorities, kept ${usedPriorityIds.length} in use`);
    } else {
      result.prioritiesSkippedReason = `${itilPriorityBoardCount} board(s) still use ITIL priorities`;
      console.log(`[ItilStandardsService.cleanup] Skipped priority cleanup: ${result.prioritiesSkippedReason}`);
    }

    return result;
  }

  /**
   * Drop the rows that point at ITIL priorities about to be deleted.
   * Without this the DELETE trips sla_policy_targets / boards FKs and rolls the
   * whole cleanup (and the board deletion around it) back.
   */
  private static async releaseItilPriorityReferences(
    trx: Knex.Transaction,
    tenant: string,
    priorityIds: string[]
  ): Promise<void> {
    const db = tenantDb(trx, tenant);

    const affectedPolicyIds: string[] = await db.table('sla_policy_targets')
      .whereIn('priority_id', priorityIds)
      .distinct('sla_policy_id')
      .pluck('sla_policy_id');

    const targetsDeleted = await db.table('sla_policy_targets')
      .whereIn('priority_id', priorityIds)
      .del();
    console.log(`[ItilStandardsService.cleanup] Deleted ${targetsDeleted} SLA targets for retiring ITIL priorities`);

    // The auto-created "ITIL Standard" policy is meaningless once it has no
    // targets left; retire it so the tenant isn't left with an empty policy.
    for (const policyId of affectedPolicyIds) {
      const policy = await db.table('sla_policies')
        .where({ sla_policy_id: policyId, is_itil_standard: true })
        .first();
      if (!policy) continue;

      const remainingTargets = await db.table('sla_policy_targets')
        .where({ sla_policy_id: policyId })
        .count('* as count')
        .first();
      if (Number(remainingTargets?.count || 0) > 0) continue;

      const clientRefs = await db.table('clients')
        .where({ sla_policy_id: policyId })
        .count('* as count')
        .first();
      if (Number(clientRefs?.count || 0) > 0) {
        console.log(`[ItilStandardsService.cleanup] Kept empty ITIL SLA policy ${policyId}: still assigned to client(s)`);
        continue;
      }

      await db.table('boards')
        .where({ sla_policy_id: policyId })
        .update({ sla_policy_id: null });

      // Tickets keep the policy stamped on them at SLA start even after moving
      // off the board or changing priority (tickets_sla_policy_fkey).
      await db.table('tickets')
        .where({ sla_policy_id: policyId })
        .update({ sla_policy_id: null });

      await db.table('sla_notification_thresholds').where({ sla_policy_id: policyId }).del();
      await db.table('sla_policies').where({ sla_policy_id: policyId }).del();
      console.log(`[ItilStandardsService.cleanup] Removed empty ITIL Standard SLA policy ${policyId}`);
    }

    await db.table('boards')
      .whereIn('default_priority_id', priorityIds)
      .update({ default_priority_id: null });

    // No FK here, but a dangling id silently breaks email-created tickets.
    await db.table('inbound_ticket_defaults')
      .whereIn('priority_id', priorityIds)
      .update({ priority_id: null });
  }
}
