import { predicateReferencesValue, type PredicateNode } from '@alga-psa/predicates';
import type { EntityDeletionConfig } from '@alga-psa/types';
import type { Knex } from 'knex';
import { releaseClientMemberships } from './clientDeletionGuard';
import { removeClientContactGroups } from './contactGroupCleanup';
import { countLiveCoManagedSeatArrangementsForClient } from './seatArrangementClientGuard';

export {
  assertClientPatchKeepsSeatArrangement, ClientSeatArrangementError, countLiveCoManagedSeatArrangementsForClient,
} from './seatArrangementClientGuard';
export { isContactGroupInUse, readContactGroupUsage, removeContactGroup, type ContactGroupRemoval, type ContactGroupUsage } from './contactGroupCleanup';

// Raw tenant scoping (not @alga-psa/db's tenantDb) so @alga-psa/core does not
// depend on @alga-psa/db — that import direction creates a core<->db build cycle.
// Every table referenced here is a standard `tenant`-column table, so qualifying
// the predicate by table name matches tenantDb.table()'s behaviour exactly.
const tenantScopedTable = (trx: Knex | Knex.Transaction, tenant: string, table: string): Knex.QueryBuilder =>
  trx(table).where(`${table}.tenant`, tenant);

const countPredicateReferences = (table: string, column: string, path: string) =>
  async (trx: Knex | Knex.Transaction, { tenant, entityId }: { tenant: string; entityId: string }): Promise<number> => {
    const rows: Array<Record<string, PredicateNode>> = await tenantScopedTable(trx, tenant, table).select(column);
    return rows.filter((row) => predicateReferencesValue(row[column], path, entityId)).length;
  };

export const countBoardChecklistApplyRules = countPredicateReferences('checklist_template_apply_rules', 'where', 'board_id');
export const countServiceRequestDefinitionChecklistApplyRules = countPredicateReferences('checklist_template_apply_rules', 'where', 'service_request_definition_id');

const countProjectTaskWorkItems = (table: 'schedule_entries' | 'time_entries') => {
  return async (trx: Knex | Knex.Transaction, options: { tenant: string; entityId: string }) => {
    const taskIds = trx('project_tasks')
      .where('project_tasks.tenant', options.tenant)
      .join('project_phases', function () {
        this.on('project_tasks.phase_id', '=', 'project_phases.phase_id')
          .andOn('project_phases.tenant', '=', 'project_tasks.tenant');
      })
      .where({ 'project_phases.project_id': options.entityId })
      .select('project_tasks.task_id');
    const result = await tenantScopedTable(trx, options.tenant, table)
      .where({ work_item_type: 'project_task' }).whereIn('work_item_id', taskIds)
      .count<{ count: string }>('* as count').first();
    return Number(result?.count ?? 0);
  };
};

const countDocumentAssociations = (entityType: string) => {
  return async (trx: Knex | Knex.Transaction, options: { tenant: string; entityId: string }) => {
    const result = await tenantScopedTable(trx, options.tenant, 'document_associations')
      .where({
        entity_id: options.entityId,
        entity_type: entityType
      })
      .count<{ count: string }>('* as count')
      .first();

    return Number(result?.count ?? 0);
  };
};

/** Co-managed workspaces this sponsor (MSP) client still holds: a provisioning
 * operation whose seat allocation has not been released (released on cancel
 * and on departure). The operation records its client only in its request, so
 * deleting or merging the client orphaned the setup and its seats invisibly. */
export const countLiveCoManagedWorkspacesForClient = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  if (!(await trx.schema.hasTable('co_managed_provisioning_operations')) ||
      !(await trx.schema.hasTable('co_managed_allocations'))) return 0;
  const result = await tenantScopedTable(trx, options.tenant, 'co_managed_provisioning_operations')
    .join('co_managed_allocations', function () {
      this.on('co_managed_allocations.allocation_id', 'co_managed_provisioning_operations.allocation_id')
        .andOn('co_managed_allocations.tenant', 'co_managed_provisioning_operations.tenant');
    })
    .whereRaw("lower(co_managed_provisioning_operations.request->>'clientId') = lower(?)", [options.entityId])
    .whereNot('co_managed_allocations.state', 'released')
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

/** Co-managed workspaces whose escalated tickets go to this (MSP) board, while
 * their seat allocation is live. Removing the queue broke escalation, and
 * before acceptance left the customer's review unable to load. */
export const countLiveCoManagedEscalationsForBoard = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  // Not gated on the co-managed capability: these rows outlive its rollout state,
  // and a zero here lets the board be removed from under them.
  if (!(await trx.schema.hasTable('co_managed_provisioning_operations')) ||
      !(await trx.schema.hasTable('co_managed_allocations'))) return 0;
  const result = await tenantScopedTable(trx, options.tenant, 'co_managed_provisioning_operations')
    .join('co_managed_allocations', function () {
      this.on('co_managed_allocations.allocation_id', 'co_managed_provisioning_operations.allocation_id')
        .andOn('co_managed_allocations.tenant', 'co_managed_provisioning_operations.tenant');
    })
    .where('co_managed_provisioning_operations.escalation_board_id', options.entityId)
    .whereNot('co_managed_allocations.state', 'released')
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

/** Boards a live (unended) co-management relationship shares with the MSP.
 * Deleting one silently removes the MSP's oversight, so it blocks deletion;
 * scope rows of ended relationships are history and do not. */
export const countCoManagedBoardScopes = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  // Not gated on the co-managed capability: these rows outlive its rollout state,
  // and a zero here lets the board be removed from under them.
  if (!(await trx.schema.hasTable('co_management_relationships')) ||
      !(await trx.schema.hasTable('co_management_board_scopes'))) return 0;
  const live = await tenantScopedTable(trx, options.tenant, 'co_management_relationships')
    .whereNull('ended_at')
    .pluck('relationship_id');
  if (!live.length) return 0;
  const result = await tenantScopedTable(trx, options.tenant, 'co_management_board_scopes')
    .where({ board_id: options.entityId })
    .whereIn('relationship_id', live)
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

const countPortalUsers = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  const result = await tenantScopedTable(trx, options.tenant, 'users')
    .where({
      contact_id: options.entityId,
      user_type: 'client'
    })
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

const countContractLineServiceDeps = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  const result = await trx('contract_line_services as cls')
    .where('cls.tenant', options.tenant)
    .join('contract_lines as cl', function () {
      this.on('cl.contract_line_id', '=', 'cls.contract_line_id')
        .andOn('cl.tenant', '=', 'cls.tenant');
    })
    .where({ 'cls.service_id': options.entityId })
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

type DescribeOptions = { tenant: string; entityId: string };
type DescribeDependency = (trx: Knex | Knex.Transaction, options: DescribeOptions) => Promise<string | undefined>;

const MAX_NAMED_DEPENDENCIES = 5;

// "Boards: A, B and 3 more" — the same shape project task status deletion uses.
const formatNamedDependencies = (prefix: string, names: string[]): string | undefined => {
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length === 0) {
    return undefined;
  }
  const visible = unique.slice(0, MAX_NAMED_DEPENDENCIES);
  const remaining = unique.length - visible.length;
  return `${prefix}: ${visible.join(', ')}${remaining > 0 ? ` and ${remaining} more` : ''}`;
};

type NamedDependencySource = {
  prefix: string;
  table: string;
  foreignKey: string;
  /** Column holding the name, on `via.table` when set, else on `table`. */
  nameColumn: string;
  /** Parent that carries the name, joined on `key` (tenant-scoped). */
  via?: { table: string; key: string };
  scope?: (query: Knex.QueryBuilder) => void;
};

// Names the rows a plain foreignKey dependency counts.
const describeNamed = (source: NamedDependencySource): DescribeDependency =>
  async (trx, { tenant, entityId }) => {
    const { table, via } = source;
    const query = tenantScopedTable(trx, tenant, table).where(`${table}.${source.foreignKey}`, entityId);
    if (via) {
      query.join(via.table, function () {
        this.on(`${via.table}.${via.key}`, '=', `${table}.${via.key}`)
          .andOn(`${via.table}.tenant`, '=', `${table}.tenant`);
      });
    }
    source.scope?.(query);
    const nameColumn = `${via ? via.table : table}.${source.nameColumn}`;
    const rows: Array<{ name: string | null }> = await query.select(`${nameColumn} as name`).orderBy(nameColumn);
    return formatNamedDependencies(source.prefix, rows.map((row) => row.name ?? ''));
  };

// Names the lines counted above and the contract each sits in, so the user
// knows where to go; a line with no contract is reachable from no screen.
const describeContractLineServiceDeps: DescribeDependency = async (trx, options) => {
  const rows: Array<{
    contract_line_name: string | null;
    contract_id: string | null;
    contract_name: string | null;
    status: string | null;
  }> = await trx('contract_line_services as cls')
    .where('cls.tenant', options.tenant)
    .join('contract_lines as cl', function () {
      this.on('cl.contract_line_id', '=', 'cls.contract_line_id')
        .andOn('cl.tenant', '=', 'cls.tenant');
    })
    .leftJoin('contracts as c', function () {
      this.on('c.contract_id', '=', 'cl.contract_id')
        .andOn('c.tenant', '=', 'cl.tenant');
    })
    .where({ 'cls.service_id': options.entityId })
    .select('cl.contract_line_name', 'cl.contract_id', 'c.contract_name', 'c.status')
    .orderBy('cl.contract_line_name');

  return formatNamedDependencies('Contract lines', rows.map((row) => {
    const lineName = row.contract_line_name || 'Unnamed contract line';
    if (!row.contract_id || !row.contract_name) {
      return `${lineName} (not attached to any contract)`;
    }
    const status = row.status ? `, ${row.status}` : '';
    return `${lineName} (contract "${row.contract_name}"${status})`;
  }));
};

// Contract template lines referencing a service, with the template each belongs to.
const describeContractTemplateLineRefs = (table: string): DescribeDependency =>
  async (trx, { tenant, entityId }) => {
    const rows: Array<{ template_line_name: string | null; template_name: string | null }> =
      await tenantScopedTable(trx, tenant, table)
        .where(`${table}.service_id`, entityId)
        .join('contract_template_lines as tl', function () {
          this.on('tl.template_line_id', '=', `${table}.template_line_id`)
            .andOn('tl.tenant', '=', `${table}.tenant`);
        })
        .leftJoin('contract_templates as ct', function () {
          this.on('ct.template_id', '=', 'tl.template_id')
            .andOn('ct.tenant', '=', 'tl.tenant');
        })
        .select('tl.template_line_name', 'ct.template_name')
        .orderBy('ct.template_name');

    return formatNamedDependencies('Contract templates', rows.map((row) => {
      const lineName = row.template_line_name || 'Unnamed line';
      return row.template_name ? `${row.template_name} (line "${lineName}")` : lineName;
    }));
  };

// Project template tasks assigned to a team, with the template each belongs to.
const describeProjectTemplateTasksForTeam: DescribeDependency = async (trx, { tenant, entityId }) => {
  const rows: Array<{ task_name: string | null; template_name: string | null }> =
    await tenantScopedTable(trx, tenant, 'project_template_tasks')
      .where('project_template_tasks.assigned_team_id', entityId)
      .leftJoin('project_template_phases as ph', function () {
        this.on('ph.template_phase_id', '=', 'project_template_tasks.template_phase_id')
          .andOn('ph.tenant', '=', 'project_template_tasks.tenant');
      })
      .leftJoin('project_templates as pt', function () {
        this.on('pt.template_id', '=', 'ph.template_id')
          .andOn('pt.tenant', '=', 'ph.tenant');
      })
      .select('project_template_tasks.task_name', 'pt.template_name')
      .orderBy('pt.template_name');

  return formatNamedDependencies('Project templates', rows.map((row) => {
    const taskName = row.task_name || 'Unnamed task';
    return row.template_name ? `${row.template_name} (task "${taskName}")` : taskName;
  }));
};

const describeUsersWithRole: DescribeDependency = async (trx, { tenant, entityId }) => {
  const rows: Array<{ first_name: string | null; last_name: string | null; email: string | null }> =
    await tenantScopedTable(trx, tenant, 'user_roles')
      .where('user_roles.role_id', entityId)
      .join('users', function () {
        this.on('users.user_id', '=', 'user_roles.user_id')
          .andOn('users.tenant', '=', 'user_roles.tenant');
      })
      .select('users.first_name', 'users.last_name', 'users.email')
      .orderBy('users.first_name');

  return formatNamedDependencies('Users', rows.map((row) =>
    [row.first_name, row.last_name].filter(Boolean).join(' ') || row.email || 'Unnamed user'
  ));
};

const describeSurveyTriggers: DescribeDependency = async (trx, { tenant, entityId }) => {
  const rows: Array<{ trigger_type: string | null }> = await tenantScopedTable(trx, tenant, 'survey_triggers')
    .where({ template_id: entityId })
    .select('trigger_type')
    .orderBy('trigger_type');
  return formatNamedDependencies('Triggers', rows.map((row) => (row.trigger_type || '').replace(/_/g, ' ')));
};

const describeBoardChecklistApplyRules: DescribeDependency = async (trx, { tenant, entityId }) => {
  const rows: Array<{ template_id: string; where: PredicateNode }> =
    await tenantScopedTable(trx, tenant, 'checklist_template_apply_rules').select('template_id', 'where');
  const templateIds = [...new Set(
    rows.filter((row) => predicateReferencesValue(row.where, 'board_id', entityId)).map((row) => row.template_id)
  )];
  if (templateIds.length === 0) {
    return undefined;
  }
  const templates: Array<{ name: string | null }> = await tenantScopedTable(trx, tenant, 'checklist_templates')
    .whereIn('template_id', templateIds)
    .select('name')
    .orderBy('name');
  return formatNamedDependencies('Checklist templates', templates.map((row) => row.name ?? ''));
};

// Keyed by the table deleteBoard reports its blocking counts under, so the
// board dialog (which has its own delete path) can name the same records.
export const BOARD_DEPENDENCY_DESCRIBERS: Record<string, DescribeDependency> = {
  inbound_ticket_defaults: describeNamed({
    prefix: 'Inbound email defaults', table: 'inbound_ticket_defaults', foreignKey: 'board_id', nameColumn: 'display_name'
  }),
  ticket_templates: describeNamed({
    prefix: 'Ticket templates', table: 'ticket_templates', foreignKey: 'board_id', nameColumn: 'name'
  }),
  // Archived schedules are not counted, so they are not named either.
  recurring_ticket_definitions: describeNamed({
    prefix: 'Recurring schedules', table: 'recurring_ticket_definitions', foreignKey: 'board_id', nameColumn: 'name',
    scope: (query) => { query.whereNull('recurring_ticket_definitions.archived_at'); }
  }),
  checklist_template_apply_rules: describeBoardChecklistApplyRules,
  canned_responses: describeNamed({
    prefix: 'Canned responses', table: 'canned_responses', foreignKey: 'board_id', nameColumn: 'name'
  }),
};

export const describeBoardDependencies = async (
  trx: Knex | Knex.Transaction,
  options: DescribeOptions,
  keys: string[]
): Promise<Record<string, string>> => {
  const descriptions: Record<string, string> = {};
  for (const key of keys) {
    const description = await BOARD_DEPENDENCY_DESCRIBERS[key]?.(trx, options);
    if (description) {
      descriptions[key] = description;
    }
  }
  return descriptions;
};

const describeBoardsWith = (foreignKey: string): DescribeDependency =>
  describeNamed({ prefix: 'Boards', table: 'boards', foreignKey, nameColumn: 'board_name' });

// composite_tax_mappings has no `tenant` column of its own (verified against the
// live schema; @alga-psa/db registers it as scope 'tenantViaParent' through
// tax_rates.composite_tax_id). So both sides are tenant-scoped through their
// parents: tax_components.tenant for the components owned by the rate being
// deleted, and the owning composite tax_rates row for the mapping itself.
//
// The relationship is indirect — tax_rates -> tax_components.tax_rate_id ->
// composite_tax_mappings.tax_component_id — so a plain `foreignKey` dependency
// cannot express it.
const countCompositeTaxComponentUsage = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  const result = await trx('composite_tax_mappings as ctm')
    .join('tax_components as tc', function () {
      this.on('tc.tax_component_id', '=', 'ctm.tax_component_id');
    })
    .join('tax_rates as owner', function () {
      this.on('owner.tax_rate_id', '=', 'ctm.composite_tax_id')
        .andOn('owner.tenant', '=', 'tc.tenant');
    })
    .where('tc.tenant', options.tenant)
    .where({ 'tc.tax_rate_id': options.entityId })
    // Mappings owned by the rate being deleted are cascaded by deleteTaxRate
    // before the components are removed, so counting them here would falsely
    // block a composite rate from deleting its own component mappings.
    .where('ctm.composite_tax_id', '!=', options.entityId)
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

// Names the other composite rates counted by countCompositeTaxComponentUsage.
const describeCompositeTaxComponentUsage: DescribeDependency = async (trx, options) => {
  const rows: Array<{ description: string | null; region_code: string | null }> =
    await trx('composite_tax_mappings as ctm')
      .join('tax_components as tc', function () {
        this.on('tc.tax_component_id', '=', 'ctm.tax_component_id');
      })
      .join('tax_rates as owner', function () {
        this.on('owner.tax_rate_id', '=', 'ctm.composite_tax_id')
          .andOn('owner.tenant', '=', 'tc.tenant');
      })
      .where('tc.tenant', options.tenant)
      .where({ 'tc.tax_rate_id': options.entityId })
      .where('ctm.composite_tax_id', '!=', options.entityId)
      .select('owner.description', 'owner.region_code')
      .orderBy('owner.description');

  return formatNamedDependencies('Composite rates', rows.map((row) =>
    row.description || row.region_code || 'Unnamed composite rate'
  ));
};

// email_sender_routes.board_id is only populated for route_type='board' (a
// table CHECK enforces it), but the predicate is spelled out so the count
// matches deleteBoard's own check exactly.
const countBoardSenderRoutes = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  const result = await tenantScopedTable(trx, options.tenant, 'email_sender_routes')
    .where({ route_type: 'board', board_id: options.entityId })
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

// Mirrors deleteBoard's own recurring-schedule check: archived definitions are
// read-only forever (loadWritableDefinition throws DEFINITION_ARCHIVED and
// there is no unarchive or hard delete), so blocking on one would leave the
// board permanently undeletable. They also never generate tickets, so their
// board_id is inert history.
const countActiveBoardRecurringDefinitions = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  const result = await tenantScopedTable(trx, options.tenant, 'recurring_ticket_definitions')
    .where({ board_id: options.entityId })
    .whereNull('archived_at')
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

const countTimeEntryBilling = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  const result = await tenantScopedTable(trx, options.tenant, 'time_entries')
    .where({
      entry_id: options.entityId,
      invoiced: true
    })
    .count<{ count: string }>('* as count')
    .first();

  return Number(result?.count ?? 0);
};

const getStatusType = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<string | null> => {
  const status = await tenantScopedTable(trx, options.tenant, 'statuses')
    .select('status_type')
    .where({
      status_id: options.entityId
    })
    .first();

  return status?.status_type ?? null;
};

// Project staging (C6): reserved or staged stock lines still hold stock. Deleting the project would leave
// those claims orphaned, so it is refused until they are released or installed.
const countActiveStagingStockClaims = async (
  trx: Knex | Knex.Transaction,
  options: { tenant: string; entityId: string }
): Promise<number> => {
  const result = await tenantScopedTable(trx, options.tenant, 'project_staging_lines')
    .where({ project_id: options.entityId, kind: 'stock' })
    .whereIn('status', ['reserved', 'staged'])
    .count<{ count: string }>('* as count')
    .first();
  return Number(result?.count ?? 0);
};

const countAssetAssociations = (entityType: string) => {
  return async (trx: Knex | Knex.Transaction, options: { tenant: string; entityId: string }) => {
    const result = await tenantScopedTable(trx, options.tenant, 'asset_associations')
      .where({
        entity_id: options.entityId,
        entity_type: entityType
      })
      .count<{ count: string }>('* as count')
      .first();

    return Number(result?.count ?? 0);
  };
};

const countTicketEntityLinks = (entityType: string) => {
  return async (trx: Knex | Knex.Transaction, options: { tenant: string; entityId: string }) => {
    const result = await tenantScopedTable(trx, options.tenant, 'ticket_entity_links')
      .where({
        entity_id: options.entityId,
        entity_type: entityType
      })
      .count<{ count: string }>('* as count')
      .first();

    return Number(result?.count ?? 0);
  };
};

const countStatusUsage = (
  statusType: string,
  table: string,
  foreignKey: string
) => {
  return async (trx: Knex | Knex.Transaction, options: { tenant: string; entityId: string }) => {
    const currentType = await getStatusType(trx, options);
    if (!currentType || currentType !== statusType) {
      return 0;
    }

    const result = await tenantScopedTable(trx, options.tenant, table)
      .where({
        [foreignKey]: options.entityId
      })
      .count<{ count: string }>('* as count')
      .first();

    return Number(result?.count ?? 0);
  };
};

export const DELETION_CONFIGS: Record<string, EntityDeletionConfig> = {
  client: {
    entityType: 'client',
    ownedExternalMappingTypes: ['client'],
    supportsInactive: true,
    supportsArchive: false,
    tagEntityType: 'client',
    beforeDelete: async (trx, options) => {
      const refusal = await releaseClientMemberships(trx, options);
      if (refusal) return refusal;
      await removeClientContactGroups(trx, { tenant: options.tenant, clientId: options.entityId });
    },
    dependencies: [
      { type: 'contact', table: 'contacts', foreignKey: 'client_id', label: 'contact' },
      {
        type: 'ticket',
        table: 'tickets',
        foreignKey: 'client_id',
        label: 'ticket',
        viewUrlTemplate: '/msp/tickets?client_id={id}'
      },
      { type: 'project', table: 'projects', foreignKey: 'client_id', label: 'project' },
      { type: 'invoice', table: 'invoices', foreignKey: 'client_id', label: 'invoice' },
      {
        type: 'document',
        table: 'document_associations',
        label: 'document',
        countQuery: countDocumentAssociations('company')
      },
      { type: 'interaction', table: 'interactions', foreignKey: 'client_id', label: 'interaction' },
      { type: 'asset', table: 'assets', foreignKey: 'client_id', label: 'asset' },
      { type: 'usage', table: 'usage_tracking', foreignKey: 'client_id', label: 'usage record' },
      { type: 'bucket_usage', table: 'bucket_usage', foreignKey: 'client_id', label: 'bucket usage record' },
      { type: 'survey_invitation', table: 'survey_invitations', foreignKey: 'client_id', label: 'survey invitation' },
      { type: 'survey_response', table: 'survey_responses', foreignKey: 'client_id', label: 'survey response' },
      { type: 'ticket_material', table: 'ticket_materials', foreignKey: 'client_id', label: 'ticket material' },
      { type: 'project_material', table: 'project_materials', foreignKey: 'client_id', label: 'project material' },
      {
        type: 'asset_association',
        table: 'asset_associations',
        label: 'asset association',
        countQuery: countAssetAssociations('client')
      },
      {
        type: 'co_managed_workspace',
        table: 'co_managed_provisioning_operations',
        label: 'co-managed IT workspace',
        countQuery: countLiveCoManagedWorkspacesForClient
      },
      {
        type: 'co_managed_seat_arrangement',
        table: 'co_managed_seat_arrangements',
        label: 'co-managed IT seat arrangement',
        countQuery: countLiveCoManagedSeatArrangementsForClient
      },
      // Removed with the client, never a reason to refuse. Shown as affected records before deletion.
      {
        type: 'invoice_copy_recipient',
        table: 'client_invoice_copy_recipients',
        foreignKey: 'client_id',
        label: 'invoice copy recipient',
        blocking: false
      }
    ]
  },
  contact: {
    entityType: 'contact',
    supportsInactive: true,
    supportsArchive: false,
    tagEntityType: 'contact',
    dependencies: [
      { type: 'ticket', table: 'tickets', foreignKey: 'contact_name_id', label: 'ticket' },
      { type: 'interaction', table: 'interactions', foreignKey: 'contact_name_id', label: 'interaction' },
      {
        type: 'document',
        table: 'document_associations',
        label: 'document',
        countQuery: countDocumentAssociations('contact')
      },
      {
        type: 'portal_user',
        table: 'users',
        label: 'portal user account',
        countQuery: countPortalUsers
      },
      { type: 'survey_invitation', table: 'survey_invitations', foreignKey: 'contact_id', label: 'survey invitation' },
      { type: 'survey_response', table: 'survey_responses', foreignKey: 'contact_id', label: 'survey response' },
      {
        type: 'asset_association',
        table: 'asset_associations',
        label: 'asset association',
        countQuery: countAssetAssociations('contact')
      },
      // FR-C5: the assignee link is a NO ACTION composite FK that
      // clearContactLinksBeforeDelete nulls and whose open assignment the
      // delete closes. Reported so the operator can see the laptop, never
      // blocking — blocking it would stop that cleanup from ever running.
      {
        type: 'assigned_asset',
        table: 'assets',
        foreignKey: 'contact_name_id',
        label: 'assigned asset',
        blocking: false
      },
      // Removed with the contact, so their copies of the client's invoices stop.
      {
        type: 'invoice_copy_recipient',
        table: 'client_invoice_copy_recipients',
        foreignKey: 'contact_name_id',
        label: 'invoice copy recipient',
        blocking: false
      }
    ]
  },
  ticket: {
    entityType: 'ticket',
    supportsInactive: false,
    supportsArchive: true,
    tagEntityType: 'ticket',
    dependencies: [
      {
        type: 'time_entry',
        table: 'time_entries',
        label: 'time entry',
        countQuery: async (trx, options) => {
          const result = await tenantScopedTable(trx, options.tenant, 'time_entries')
            .where({ work_item_id: options.entityId, work_item_type: 'ticket' })
            .count<{ count: string }>('* as count')
            .first();
          return Number(result?.count ?? 0);
        }
      },
      {
        type: 'schedule_entry',
        table: 'schedule_entries',
        label: 'schedule entry',
        countQuery: async (trx, options) => {
          const result = await tenantScopedTable(trx, options.tenant, 'schedule_entries')
            .where({ work_item_id: options.entityId, work_item_type: 'ticket' })
            .count<{ count: string }>('* as count')
            .first();
          return Number(result?.count ?? 0);
        }
      },
      { type: 'interaction', table: 'interactions', foreignKey: 'ticket_id', label: 'interaction' },
      { type: 'ticket_material', table: 'ticket_materials', foreignKey: 'ticket_id', label: 'material' },
      { type: 'ticket_fixed_fee_service', table: 'ticket_fixed_fee_services', foreignKey: 'ticket_id', label: 'fixed-fee service' },
      {
        type: 'asset_association',
        table: 'asset_associations',
        label: 'asset association',
        countQuery: countAssetAssociations('ticket')
      }
    ]
  },
  project: {
    entityType: 'project',
    supportsInactive: false,
    supportsArchive: true,
    tagEntityType: 'project',
    dependencies: [
      { type: 'interaction', table: 'interactions', foreignKey: 'project_id', label: 'interaction' },
      {
        type: 'schedule_entry',
        table: 'schedule_entries',
        label: 'schedule entry',
        countQuery: countProjectTaskWorkItems('schedule_entries')
      },
      {
        type: 'time_entry', table: 'time_entries', label: 'time entry',
        countQuery: countProjectTaskWorkItems('time_entries')
      },
      { type: 'project_material', table: 'project_materials', foreignKey: 'project_id', label: 'material' },
      {
        type: 'staging_stock_claim',
        table: 'project_staging_lines',
        label: 'reserved or staged stock item',
        countQuery: countActiveStagingStockClaims
      },
      {
        type: 'asset_association',
        table: 'asset_associations',
        label: 'asset association',
        countQuery: countAssetAssociations('project')
      },
      {
        type: 'ticket_entity_link',
        table: 'ticket_entity_links',
        label: 'ticket link',
        countQuery: countTicketEntityLinks('project')
      }
    ]
  },
  category: {
    entityType: 'category',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      {
        type: 'subcategory', table: 'categories', foreignKey: 'parent_category', label: 'subcategory',
        describe: describeNamed({ prefix: 'Subcategories', table: 'categories', foreignKey: 'parent_category', nameColumn: 'category_name' })
      },
      { type: 'ticket', table: 'tickets', foreignKey: 'category_id', label: 'ticket' },
      { type: 'ticket_subcategory', table: 'tickets', foreignKey: 'subcategory_id', label: 'ticket (as subcategory)' },
      {
        type: 'service', table: 'service_catalog', foreignKey: 'category_id', label: 'service',
        describe: describeNamed({ prefix: 'Services', table: 'service_catalog', foreignKey: 'category_id', nameColumn: 'service_name' })
      }
    ]
  },
  status: {
    entityType: 'status',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      {
        type: 'ticket',
        table: 'tickets',
        label: 'ticket',
        countQuery: countStatusUsage('ticket', 'tickets', 'status_id')
      },
      {
        type: 'project',
        table: 'projects',
        label: 'project',
        countQuery: countStatusUsage('project', 'projects', 'status')
      },
      {
        type: 'project_task',
        table: 'project_tasks',
        label: 'project task',
        countQuery: countStatusUsage('project_task', 'project_tasks', 'status_id')
      },
      {
        type: 'project_status_mapping',
        table: 'project_status_mappings',
        label: 'project status mapping',
        countQuery: countStatusUsage('project_task', 'project_status_mappings', 'status_id')
      },
      {
        type: 'project_template_status_mapping',
        table: 'project_template_status_mappings',
        label: 'project template status column',
        countQuery: countStatusUsage('project_task', 'project_template_status_mappings', 'status_id')
      },
      {
        type: 'interaction',
        table: 'interactions',
        label: 'interaction',
        countQuery: countStatusUsage('interaction', 'interactions', 'status_id')
      },
      {
        type: 'board_notification_status',
        table: 'board_notification_rule_statuses',
        foreignKey: 'status_id',
        label: 'board notification rule'
      }
    ]
  },
  team: {
    entityType: 'team',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      // team_members is intentionally not a blocker: a team lead is optional (teams.manager_id
      // is nullable), so a team can have any number of members, including none. Member rows
      // are owned by the team; Team.delete removes them inside the deletion transaction.
      { type: 'ticket', table: 'tickets', foreignKey: 'assigned_team_id', label: 'assigned ticket' },
      { type: 'project_task', table: 'project_tasks', foreignKey: 'assigned_team_id', label: 'assigned project task' },
      {
        type: 'project_template_task', table: 'project_template_tasks', foreignKey: 'assigned_team_id', label: 'project template task',
        describe: describeProjectTemplateTasksForTeam
      },
      {
        type: 'board', table: 'boards', foreignKey: 'default_assigned_team_id', label: 'board default team',
        describe: describeBoardsWith('default_assigned_team_id')
      },
      {
        type: 'board_notification_recipient',
        table: 'board_notification_rule_recipients',
        foreignKey: 'team_id',
        label: 'board notification rule'
      }
    ]
  },
  user: {
    entityType: 'user',
    supportsInactive: true,
    supportsArchive: false,
    dependencies: [
      { type: 'ticket', table: 'tickets', foreignKey: 'assigned_to', label: 'assigned ticket' },
      { type: 'time_entry', table: 'time_entries', foreignKey: 'user_id', label: 'time entry' },
      { type: 'time_sheet', table: 'time_sheets', foreignKey: 'user_id', label: 'time sheet' },
      { type: 'comment', table: 'comments', foreignKey: 'user_id', label: 'comment' },
      { type: 'interaction', table: 'interactions', foreignKey: 'user_id', label: 'interaction' },
      { type: 'project_task', table: 'project_tasks', foreignKey: 'assigned_to', label: 'assigned project task' },
      { type: 'resource', table: 'resources', foreignKey: 'user_id', label: 'resource record' },
      {
        type: 'schedule_assignee',
        table: 'schedule_entry_assignees',
        foreignKey: 'user_id',
        label: 'schedule assignment'
      },
      {
        type: 'team_member', table: 'team_members', foreignKey: 'user_id', label: 'team membership',
        describe: describeNamed({
          prefix: 'Teams', table: 'team_members', foreignKey: 'user_id', nameColumn: 'team_name',
          via: { table: 'teams', key: 'team_id' }
        })
      },
      {
        type: 'team_manager', table: 'teams', foreignKey: 'manager_id', label: 'managed team',
        describe: describeNamed({ prefix: 'Teams', table: 'teams', foreignKey: 'manager_id', nameColumn: 'team_name' })
      },
      {
        type: 'board_default_assignee', table: 'boards', foreignKey: 'default_assigned_to', label: 'board default assignment',
        describe: describeBoardsWith('default_assigned_to')
      },
      { type: 'ticket_resource', table: 'ticket_resources', foreignKey: 'assigned_to', label: 'ticket resource assignment' },
      { type: 'task_resource', table: 'task_resources', foreignKey: 'assigned_to', label: 'task resource assignment' },
      { type: 'invoice_annotation', table: 'invoice_annotations', foreignKey: 'user_id', label: 'invoice annotation' },
      { type: 'job', table: 'jobs', foreignKey: 'user_id', label: 'job' },
      { type: 'comment_reaction', table: 'comment_reactions', foreignKey: 'user_id', label: 'comment reaction' },
      { type: 'project_task_comment_reaction', table: 'project_task_comment_reactions', foreignKey: 'user_id', label: 'project task comment reaction' }
    ]
  },
  contract_line: {
    entityType: 'contract_line',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      {
        type: 'service_config',
        table: 'contract_line_services',
        foreignKey: 'contract_line_id',
        label: 'service configuration'
      },
      { type: 'usage', table: 'usage_tracking', foreignKey: 'contract_line_id', label: 'usage record' },
      { type: 'bucket_usage', table: 'bucket_usage', foreignKey: 'contract_line_id', label: 'bucket usage record' },
      { type: 'bucket', table: 'contract_line_buckets', foreignKey: 'contract_line_id', label: 'bucket pool' },
      { type: 'time_entry', table: 'time_entries', foreignKey: 'contract_line_id', label: 'time entry' }
    ]
  },
  service: {
    entityType: 'service',
    ownedExternalMappingTypes: ['service'],
    supportsInactive: true,
    supportsArchive: false,
    dependencies: [
      { type: 'time_entry', table: 'time_entries', foreignKey: 'service_id', label: 'time entry' },
      { type: 'bucket_usage', table: 'bucket_usage', foreignKey: 'service_catalog_id', label: 'bucket usage record' },
      {
        type: 'bucket_member', table: 'contract_line_bucket_services', foreignKey: 'service_id', label: 'bucket pool member',
        describe: describeNamed({
          prefix: 'Contract lines', table: 'contract_line_bucket_services', foreignKey: 'service_id',
          nameColumn: 'contract_line_name', via: { table: 'contract_lines', key: 'contract_line_id' }
        })
      },
      { type: 'usage', table: 'usage_tracking', foreignKey: 'service_id', label: 'usage record' },
      {
        type: 'contract_line_service',
        table: 'contract_line_services',
        foreignKey: 'service_id',
        countQuery: countContractLineServiceDeps,
        describe: describeContractLineServiceDeps,
        label: 'contract line configuration',
        // Contract lines live inside contracts; the contract-lines tab lists presets.
        viewUrlTemplate: '/msp/billing?tab=client-contracts'
      },
      {
        type: 'contract_template_line_default', table: 'contract_template_line_defaults', foreignKey: 'service_id', label: 'contract template default',
        describe: describeContractTemplateLineRefs('contract_template_line_defaults')
      },
      {
        type: 'contract_template_line_service', table: 'contract_template_line_services', foreignKey: 'service_id', label: 'contract template service',
        describe: describeContractTemplateLineRefs('contract_template_line_services')
      },
      { type: 'invoice_charge', table: 'invoice_charges', foreignKey: 'service_id', label: 'invoice charge' },
      { type: 'invoice_charge_target', table: 'invoice_charges', foreignKey: 'applies_to_service_id', label: 'invoice charge target' },
      { type: 'invoice_charge_detail', table: 'invoice_charge_details', foreignKey: 'service_id', label: 'invoice charge detail' },
      { type: 'ticket_material', table: 'ticket_materials', foreignKey: 'service_id', label: 'ticket material' },
      { type: 'ticket_fixed_fee_service', table: 'ticket_fixed_fee_services', foreignKey: 'service_id', label: 'ticket fixed-fee service' },
      { type: 'project_material', table: 'project_materials', foreignKey: 'service_id', label: 'project material' },
      { type: 'service_configuration', table: 'contract_line_service_configuration', foreignKey: 'service_id', label: 'service configuration' },
      { type: 'stock_level', table: 'stock_levels', foreignKey: 'service_id', label: 'stock balance' },
      { type: 'stock_unit', table: 'stock_units', foreignKey: 'service_id', label: 'serialized unit' },
      { type: 'stock_movement', table: 'stock_movements', foreignKey: 'service_id', label: 'stock movement' }
    ]
  },
  tax_rate: {
    entityType: 'tax_rate',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      {
        type: 'client_tax_rate', table: 'client_tax_rates', foreignKey: 'tax_rate_id', label: 'client tax assignment',
        describe: describeNamed({
          prefix: 'Clients', table: 'client_tax_rates', foreignKey: 'tax_rate_id', nameColumn: 'client_name',
          via: { table: 'clients', key: 'client_id' }
        })
      },
      { type: 'time_entry', table: 'time_entries', foreignKey: 'tax_rate_id', label: 'time entry' },
      {
        type: 'service', table: 'service_catalog', foreignKey: 'tax_rate_id', label: 'service',
        describe: describeNamed({ prefix: 'Services', table: 'service_catalog', foreignKey: 'tax_rate_id', nameColumn: 'service_name' })
      },
      {
        // This rate's tax_components are referenced by *other* composite rates'
        // mappings. deleteTaxRate deletes this rate's components, which would
        // raise 23503 on composite_tax_mappings_tax_component_id_foreign
        // (NO ACTION) mid-transaction. Block with a friendly count instead.
        type: 'composite_tax_mapping',
        table: 'composite_tax_mappings',
        label: 'composite tax mapping',
        countQuery: countCompositeTaxComponentUsage,
        describe: describeCompositeTaxComponentUsage
      }
    ]
  },
  asset: {
    entityType: 'asset',
    ownedExternalMappingTypes: ['asset'],
    supportsInactive: true,
    supportsArchive: false,
    // Maintenance schedules and ticket-entity links are cascaded by
    // deleteAsset, so they no longer block validation.
    dependencies: []
  },
  document: {
    entityType: 'document',
    supportsInactive: false,
    supportsArchive: false,
    tagEntityType: 'document',
    dependencies: []
  },
  invoice_template: {
    entityType: 'invoice_template',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      { type: 'invoice', table: 'invoices', foreignKey: 'template_id', label: 'invoice' },
      {
        type: 'client', table: 'clients', foreignKey: 'invoice_template_id', label: 'client',
        describe: describeNamed({ prefix: 'Clients', table: 'clients', foreignKey: 'invoice_template_id', nameColumn: 'client_name' })
      },
      {
        type: 'conditional_rule',
        table: 'conditional_display_rules',
        foreignKey: 'template_id',
        label: 'conditional display rule'
      }
    ]
  },
  survey_template: {
    entityType: 'survey_template',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      {
        type: 'survey_trigger', table: 'survey_triggers', foreignKey: 'template_id', label: 'survey trigger',
        describe: describeSurveyTriggers
      },
      { type: 'survey_invitation', table: 'survey_invitations', foreignKey: 'template_id', label: 'survey invitation' },
      { type: 'survey_response', table: 'survey_responses', foreignKey: 'template_id', label: 'survey response' }
    ]
  },
  workflow: {
    entityType: 'workflow',
    supportsInactive: true,
    supportsArchive: false,
    dependencies: []
  },
  schedule_entry: {
    entityType: 'schedule_entry',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: []
  },
  time_entry: {
    entityType: 'time_entry',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      {
        type: 'billed',
        table: 'time_entries',
        label: 'billing record',
        countQuery: countTimeEntryBilling
      },
      { type: 'invoice_time_entry', table: 'invoice_time_entries', foreignKey: 'entry_id', label: 'invoice line item' }
    ]
  },
  priority: {
    entityType: 'priority',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      { type: 'ticket', table: 'tickets', foreignKey: 'priority_id', label: 'ticket' },
      {
        type: 'board_default', table: 'boards', foreignKey: 'default_priority_id', label: 'board default priority',
        describe: describeBoardsWith('default_priority_id')
      },
      {
        type: 'sla_policy_target', table: 'sla_policy_targets', foreignKey: 'priority_id', label: 'SLA policy target',
        describe: describeNamed({
          prefix: 'SLA policies', table: 'sla_policy_targets', foreignKey: 'priority_id', nameColumn: 'policy_name',
          via: { table: 'sla_policies', key: 'sla_policy_id' }
        })
      }
    ]
  },
  board: {
    entityType: 'board',
    supportsInactive: false,
    supportsArchive: false,
    // deleteBoard blocks on these with its own codes before it ever reaches the
    // lightweight path; they are mirrored here so that path reports a proper
    // dependency instead of letting the raw FK error escape.
    dependencies: [
      { type: 'ticket', table: 'tickets', foreignKey: 'board_id', label: 'ticket' },
      { type: 'category', table: 'categories', foreignKey: 'board_id', label: 'category' },
      {
        type: 'inbound_ticket_default', table: 'inbound_ticket_defaults', foreignKey: 'board_id', label: 'inbound email default',
        describe: BOARD_DEPENDENCY_DESCRIBERS.inbound_ticket_defaults
      },
      {
        type: 'email_sender_route',
        table: 'email_sender_routes',
        label: 'outbound sender route',
        countQuery: countBoardSenderRoutes
      },
      {
        type: 'ticket_template', table: 'ticket_templates', foreignKey: 'board_id', label: 'ticket template',
        describe: BOARD_DEPENDENCY_DESCRIBERS.ticket_templates
      },
      {
        type: 'recurring_ticket_definition',
        table: 'recurring_ticket_definitions',
        label: 'recurring ticket schedule',
        countQuery: countActiveBoardRecurringDefinitions,
        describe: BOARD_DEPENDENCY_DESCRIBERS.recurring_ticket_definitions
      },
      {
        type: 'checklist_apply_rule', table: 'checklist_template_apply_rules', countQuery: countBoardChecklistApplyRules, label: 'checklist apply rule',
        describe: BOARD_DEPENDENCY_DESCRIBERS.checklist_template_apply_rules
      },
      // board_id is only ever set when scope='board' (canned_responses_scope_target_check),
      // so a plain board_id count already means "board-scoped response".
      {
        type: 'canned_response', table: 'canned_responses', foreignKey: 'board_id', label: 'board canned response',
        describe: BOARD_DEPENDENCY_DESCRIBERS.canned_responses
      },
      {
        type: 'co_managed_board_scope',
        table: 'co_management_board_scopes',
        label: 'co-managed relationship',
        countQuery: countCoManagedBoardScopes
      },
      {
        type: 'co_managed_escalation',
        table: 'co_managed_provisioning_operations',
        label: 'co-managed escalation queue',
        countQuery: countLiveCoManagedEscalationsForBoard
      }
    ]
  },
  service_request_definition: {
    entityType: 'service_request_definition',
    supportsInactive: false,
    supportsArchive: true,
    dependencies: [
      { type: 'submission', table: 'service_request_submissions', foreignKey: 'definition_id', label: 'submission' },
      {
        type: 'checklist_apply_rule',
        table: 'checklist_template_apply_rules',
        countQuery: countServiceRequestDefinitionChecklistApplyRules,
        label: 'checklist apply rule'
      }
    ]
  },
  interaction_type: {
    entityType: 'interaction_type',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      { type: 'interaction', table: 'interactions', foreignKey: 'type_id', label: 'interaction' }
    ]
  },
  role: {
    entityType: 'role',
    supportsInactive: false,
    supportsArchive: false,
    dependencies: [
      { type: 'user', table: 'user_roles', foreignKey: 'role_id', label: 'user assignment', describe: describeUsersWithRole }
    ]
  },
  quote: {
    entityType: 'quote',
    supportsInactive: false,
    supportsArchive: true,
    dependencies: [
      {
        type: 'quote_state',
        table: 'quotes',
        label: 'business history',
        countQuery: async (trx, options) => {
          const record = await tenantScopedTable(trx, options.tenant, 'quotes')
            .select('status')
            .where({ quote_id: options.entityId })
            .first();
          return record?.status && record.status !== 'draft' ? 1 : 0;
        }
      },
      {
        type: 'quote_activity',
        table: 'quote_activities',
        label: 'quote activity',
        countQuery: async (trx, options) => {
          // Every save writes an 'updated' row; only real history (sent, status
          // changes, conversions...) should block a hard delete of a draft.
          const query = tenantScopedTable(trx, options.tenant, 'quote_activities')
            .where({ quote_id: options.entityId })
            .whereNotIn('activity_type', ['created', 'updated']);

          const quote = await tenantScopedTable(trx, options.tenant, 'quotes')
            .select('status')
            .where({ quote_id: options.entityId })
            .first();

          // A quote still sitting in draft may have been round-tripped through
          // approval (draft -> pending_approval -> draft). Those rows describe
          // the draft's own editing history, not business history that must
          // outlive it, so they must not refuse the delete the way a `sent` or
          // `converted` transition does (alga-2026-0002902). Unrecognised
          // metadata keeps blocking: coalesce makes a null next_status fail the
          // match rather than silently dropping the row from the count.
          if (quote?.status === 'draft') {
            query
              .whereNot('activity_type', 'approval_changes_requested')
              .whereNot(function (this: Knex.QueryBuilder) {
                this.where('activity_type', 'status_changed')
                  .whereRaw("coalesce(quote_activities.metadata->>'next_status', '') in (?, ?)", [
                    'draft',
                    'pending_approval',
                  ]);
              });
          }

          const result = await query
            .count<{ count: string }>('* as count')
            .first();
          return Number(result?.count ?? 0);
        }
      },
      {
        type: 'quote_email',
        table: 'email_sending_logs',
        label: 'sent email',
        countQuery: async (trx, options) => {
          const result = await tenantScopedTable(trx, options.tenant, 'email_sending_logs')
            .where({ entity_type: 'quote', entity_id: options.entityId })
            .count<{ count: string }>('* as count')
            .first();
          return Number(result?.count ?? 0);
        }
      },
      {
        type: 'converted_record',
        table: 'quotes',
        label: 'converted billing record',
        countQuery: async (trx, options) => {
          const record = await tenantScopedTable(trx, options.tenant, 'quotes')
            .select('converted_contract_id', 'converted_invoice_id')
            .where({ quote_id: options.entityId })
            .first();
          return record?.converted_contract_id || record?.converted_invoice_id ? 1 : 0;
        }
      },
      {
        type: 'document',
        table: 'document_associations',
        label: 'document',
        countQuery: countDocumentAssociations('quote')
      }
    ]
  }
};

export function getDeletionConfig(entityType: string): EntityDeletionConfig | undefined {
  return DELETION_CONFIGS[entityType];
}
