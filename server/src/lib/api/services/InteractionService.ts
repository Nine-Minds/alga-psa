import { isValidInteractionType } from '@alga-psa/shared/lib/interactions/interactionType';
import type { Knex } from 'knex';
import { hasApiContextPermission } from '../middleware/apiContextPermission';
import { assertHumanWorkOwner } from '@alga-psa/shared/lib/humanWork/assertHumanWorkAssignee';
import {
  BaseService,
  type ListOptions,
  type ListResult,
  type ServiceContext,
  stampViaPrincipalRow,
  tenantDb,
  withTransaction,
} from '@alga-psa/db';
import type { IInteraction } from '@alga-psa/types';
import { resolveInteractionReadScope } from '@alga-psa/clients/lib/interactionAuthorizationSql';
import { subjectFromServiceContext } from './serviceContextSubject';
import {
  createInteractionWithSideEffects,
  createInteractionScheduleEntry,
  resolveScheduleAssignees,
} from '@alga-psa/clients/actions/interactionCreateHelper';
import { ForbiddenError, NotFoundError, ValidationError } from '../middleware/apiMiddleware';
import type {
  CreateInteractionApi,
  InteractionTypeResponse,
  UpdateInteractionApi,
} from '../schemas/interactionSchemas';

function invalidInteractionType() {
  return new ValidationError('type_id is not a valid interaction type for this tenant', {
    reason: 'INVALID_INTERACTION_TYPE',
  });
}

export interface InteractionListOptions extends ListOptions {
  client_id?: string;
  contact_id?: string;
  opportunity_id?: string;
  ticket_id?: string;
  project_id?: string;
  user_id?: string;
  type_id?: string;
  status_id?: string;
  is_closed?: boolean;
  date_from?: string;
  date_to?: string;
  page_size?: number;
}

export interface InteractionStatusResponse {
  status_id: string;
  name: string;
  is_closed: boolean;
  is_default: boolean | null;
  order_number: number | null;
}

export type InteractionApiRow = Omit<IInteraction, 'type_name'> & {
  type_name: string | null;
  project_id?: string | null;
  visibility?: 'internal' | 'client_visible';
};

type InteractionCreateHelperInput = Parameters<
  typeof createInteractionWithSideEffects
>[0]['interactionData'] & {
  project_id?: string | null;
};

const FILTER_COLUMNS: Record<string, string> = {
  client_id: 'i.client_id',
  contact_id: 'i.contact_name_id',
  opportunity_id: 'i.opportunity_id',
  ticket_id: 'i.ticket_id',
  project_id: 'i.project_id',
  user_id: 'i.user_id',
  type_id: 'i.type_id',
  status_id: 'i.status_id',
};

function applyInteractionFilters(
  query: Knex.QueryBuilder,
  options: InteractionListOptions,
  scopedDb: ReturnType<typeof tenantDb>,
): Knex.QueryBuilder {
  for (const [filter, column] of Object.entries(FILTER_COLUMNS)) {
    const value = options[filter as keyof InteractionListOptions];
    if (typeof value === 'string' && value) {
      query.where(column, value);
    }
  }

  if (typeof options.is_closed === 'boolean') {
    const statusIds = scopedDb.table('statuses')
      .select('status_id')
      .where({ status_type: 'interaction', is_closed: options.is_closed });
    if (options.is_closed) {
      query.whereIn('i.status_id', statusIds);
    } else {
      // No status yet counts as open.
      query.where((open: Knex.QueryBuilder) => {
        open.whereNull('i.status_id').orWhereIn('i.status_id', statusIds);
      });
    }
  }

  if (options.date_from) {
    query.where('i.interaction_date', '>=', options.date_from);
  }
  if (options.date_to) {
    query.where('i.interaction_date', '<=', options.date_to);
  }

  return query;
}

function buildHydratedInteractionQuery(knex: Knex, tenant: string): Knex.QueryBuilder {
  const scopedDb = tenantDb(knex, tenant);
  const query = scopedDb.table('interactions as i');
  scopedDb.tenantJoin(query, 'interaction_types as it', 'i.type_id', 'it.type_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'system_interaction_types as sit', 'i.type_id', 'sit.type_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'contacts as c', 'i.contact_name_id', 'c.contact_name_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'clients as cl', 'i.client_id', 'cl.client_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'users as u', 'i.user_id', 'u.user_id', { type: 'left' });
  scopedDb.tenantJoin(query, 'statuses as s', 'i.status_id', 's.status_id', { type: 'left' });

  return query.select(
    'i.*',
    knex.raw('COALESCE(it.type_name, sit.type_name) as type_name'),
    knex.raw('COALESCE(it.icon, sit.icon) as icon'),
    'c.full_name as contact_name',
    'cl.client_name',
    'u.username as user_name',
    's.name as status_name',
    's.is_closed as is_status_closed',
  );
}

function normalizeInteractionRow(row: InteractionApiRow): InteractionApiRow {
  return {
    ...row,
    type_name: row.type_name?.toLowerCase() ?? null,
  };
}

export class InteractionService extends BaseService<InteractionApiRow> {
  constructor() {
    super({
      tableName: 'interactions',
      primaryKey: 'interaction_id',
      tenantColumn: 'tenant',
      searchableFields: ['title', 'notes'],
      viaPrincipalColumns: { create: ['created_via_principal_id'] },
      defaultSort: 'interaction_date',
      defaultOrder: 'desc',
    });
  }

  async list(
    options: InteractionListOptions,
    context: ServiceContext,
  ): Promise<ListResult<InteractionApiRow>> {
    const knex = await this.getDbForContext(context);
    const page = options.page ?? 1;
    const pageSize = options.page_size ?? options.limit ?? 25;

    const scopedDb = tenantDb(knex, context.tenant);
    // Narrow data and count alike, before filters and pagination: the page and the total cover the readable set.
    const readScope = await resolveInteractionReadScope(knex, context.tenant, subjectFromServiceContext(context), 'i');
    const dataQuery = applyInteractionFilters(
      buildHydratedInteractionQuery(knex, context.tenant),
      options,
      scopedDb,
    )
      .orderBy('i.interaction_date', 'desc')
      .orderBy('i.interaction_id', 'desc')
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    const countQuery = applyInteractionFilters(
      scopedDb.table('interactions as i'),
      options,
      scopedDb,
    );
    readScope.apply(dataQuery);
    readScope.apply(countQuery);

    const [data, countRow] = await Promise.all([
      dataQuery as Promise<InteractionApiRow[]>,
      countQuery.count('i.interaction_id as count').first() as Promise<{ count: string | number } | undefined>,
    ]);

    return {
      data: data.map(normalizeInteractionRow),
      total: Number(countRow?.count ?? 0),
    };
  }

  async getById(id: string, context: ServiceContext): Promise<InteractionApiRow | null> {
    const knex = await this.getDbForContext(context);
    const hydrated = buildHydratedInteractionQuery(knex, context.tenant).where('i.interaction_id', id);
    (await resolveInteractionReadScope(knex, context.tenant, subjectFromServiceContext(context), 'i')).apply(hydrated);
    const interaction = await hydrated.first();
    return interaction
      ? normalizeInteractionRow(interaction as InteractionApiRow)
      : null;
  }

  async create(
    data: CreateInteractionApi | Partial<InteractionApiRow>,
    context: ServiceContext,
  ): Promise<InteractionApiRow> {
    const knex = await this.getDbForContext(context);
    let publishSideEffects: (() => Promise<void>) | undefined;
    let publishScheduleEntryCreated: (() => Promise<void>) | undefined;
    const input = data as CreateInteractionApi;
    // Human-work guard: ownership defaults to the caller, who must be a licensed user.
    await assertHumanWorkOwner(knex, context.tenant, context.userId, 'user_id');
    const assignedUserIds = input.create_schedule_entry
      ? resolveScheduleAssignees(context.userId, input.schedule_assigned_user_ids, context.user?.user_type)
      : [];
    if (input.create_schedule_entry) {
      if (!input.start_time || !Number.isFinite(new Date(input.start_time).getTime())) {
        throw new ValidationError('start_time is required when creating a schedule entry');
      }
      if (assignedUserIds.some((id) => id !== context.userId) &&
          (!context.user || !await hasApiContextPermission(context, 'user_schedule', 'update', knex))) {
        throw new ForbiddenError('Permission denied to assign schedule entries to other users.');
      }
    }

    const interaction = await withTransaction(knex, async (trx) => {
      const interactionData: InteractionCreateHelperInput = {
        type_id: input.type_id,
        client_id: input.client_id ?? null,
        contact_name_id: input.contact_name_id ?? null,
        ticket_id: input.ticket_id ?? null,
        project_id: input.project_id ?? null,
        opportunity_id: input.opportunity_id ?? null,
        title: input.title ?? 'Interaction',
        notes: input.notes,
        duration: input.duration ?? null,
        start_time: input.start_time ? new Date(input.start_time) : undefined,
        end_time: input.end_time ? new Date(input.end_time) : undefined,
        interaction_date: input.interaction_date ? new Date(input.interaction_date) : undefined,
        user_id: context.userId,
      };
      const result = await createInteractionWithSideEffects({
        tenant: context.tenant,
        trx,
        user: context.user,
        interactionData,
      }).catch(error => {
        if (error?.code === 'INVALID_INTERACTION_TYPE') {
          throw invalidInteractionType();
        }
        throw error;
      });
      publishSideEffects = result.publishSideEffects;
      // The shared helper writes the row itself, so BaseService's create-time via
      // stamping never runs here; stamp it in the same transaction.
      await stampViaPrincipalRow(trx, context, 'interactions', { interaction_id: result.interaction.interaction_id }, 'created_via_principal_id');
      if (input.create_schedule_entry) {
        try {
          const scheduled = await createInteractionScheduleEntry({
            tenant: context.tenant,
            trx,
            interaction: result.interaction,
            assignedUserIds,
            assignedByUserId: context.userId,
          });
          publishScheduleEntryCreated = scheduled?.publishScheduleEntryCreated;
          if (scheduled) {
            await stampViaPrincipalRow(trx, context, 'schedule_entries', { entry_id: scheduled.entry.entry_id }, 'created_via_principal_id');
          }
        } catch (error) {
          if (error instanceof Error && /^Users .+ not found/.test(error.message)) {
            throw new ValidationError('One or more assigned users could not be found.');
          }
          throw error;
        }
      }
      return result.interaction;
    });

    await publishSideEffects?.();
    await publishScheduleEntryCreated?.();
    return interaction as InteractionApiRow;
  }

  async listStatuses(context: ServiceContext): Promise<InteractionStatusResponse[]> {
    const knex = await this.getDbForContext(context);
    const rows = await tenantDb(knex, context.tenant).table('statuses')
      .where({ status_type: 'interaction' })
      .select('status_id', 'name', 'is_closed', 'is_default', 'order_number')
      .orderBy('order_number', 'asc')
      .orderBy('name', 'asc');
    return rows.map((row: Record<string, unknown>) => ({
      status_id: String(row.status_id),
      name: String(row.name),
      is_closed: Boolean(row.is_closed),
      is_default: row.is_default == null ? null : Boolean(row.is_default),
      order_number: row.order_number == null ? null : Number(row.order_number),
    }));
  }

  async updateStatusOrNotes(
    interactionId: string,
    data: UpdateInteractionApi,
    context: ServiceContext,
  ): Promise<InteractionApiRow> {
    const knex = await this.getDbForContext(context);
    return withTransaction(knex, async (trx) => {
      const scopedDb = tenantDb(trx, context.tenant);

      // An interaction outside the caller's scope is indistinguishable from a missing one.
      const existingQuery = scopedDb.table('interactions').where({ interaction_id: interactionId });
      (await resolveInteractionReadScope(trx, context.tenant, subjectFromServiceContext(context))).apply(existingQuery);
      const existing = await existingQuery.select('interaction_id', 'type_id').first();
      if (!existing) {
        throw new NotFoundError('Interaction not found');
      }

      if (!await isValidInteractionType(trx, context.tenant, existing.type_id)) {
        throw invalidInteractionType();
      }

      if (data.status_id) {
        const status = await scopedDb.table('statuses')
          .where({ status_id: data.status_id, status_type: 'interaction' })
          .select('status_id')
          .first();
        if (!status) {
          throw new ValidationError('status_id is not an interaction status');
        }
      }

      const patch: Record<string, unknown> = {};
      if (data.status_id !== undefined) patch.status_id = data.status_id;
      if (data.notes !== undefined) patch.notes = data.notes;
      const updated = await scopedDb.table('interactions')
        .where({ interaction_id: interactionId, type_id: existing.type_id }).update(patch);
      if (!updated) throw new NotFoundError('Interaction not found');

      const row = await buildHydratedInteractionQuery(trx, context.tenant)
        .where('i.interaction_id', interactionId)
        .first();
      return normalizeInteractionRow(row as InteractionApiRow);
    });
  }

  async listTypes(context: ServiceContext): Promise<InteractionTypeResponse[]> {
    const knex = await this.getDbForContext(context);
    const scopedDb = tenantDb(knex, context.tenant);
    const [systemTypes, tenantTypes] = await Promise.all([
      scopedDb.table('system_interaction_types')
        .select('type_id', 'type_name', 'icon'),
      scopedDb.table('interaction_types')
        .select('type_id', 'type_name', 'icon'),
    ]);

    return [
      ...systemTypes.map((type) => ({
        type_id: type.type_id,
        type_name: type.type_name,
        icon: type.icon ?? null,
        is_system: true,
      })),
      ...tenantTypes.map((type) => ({
        type_id: type.type_id,
        type_name: type.type_name,
        icon: type.icon ?? null,
        is_system: false,
      })),
    ].sort((left, right) => left.type_name.localeCompare(right.type_name));
  }
}
