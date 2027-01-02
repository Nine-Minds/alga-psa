import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';

import { bindWorkflowTagSelections, WORKFLOW_DRAFT_TAG_REFERRER, WORKFLOW_VERSION_TAG_REFERRER, writeWorkflowTagReferences } from './workflowTagReferences';

export type WorkflowDefinitionRecord = {
  workflow_id: string;
  // uuid Citus distribution column. The legacy textual `tenant_id` column is
  // being phased out (dropped in the cleanup migration) and is not referenced here.
  tenant: string;
  key?: string | null;
  name: string;
  description?: string | null;
  payload_schema_ref: string;
  payload_schema_mode?: 'inferred' | 'pinned' | string | null;
  pinned_payload_schema_ref?: string | null;
  payload_schema_provenance?: string | null;
  trigger?: Record<string, unknown> | null;
  draft_definition: Record<string, unknown>;
  draft_version: number;
  status: string;
  validation_status?: string | null;
  validation_errors?: Record<string, unknown>[] | null;
  validation_warnings?: Record<string, unknown>[] | null;
  validation_context_json?: Record<string, unknown> | null;
  validation_payload_schema_hash?: string | null;
  validated_at?: string | null;
  published_version?: number | null;
  is_system?: boolean;
  is_visible?: boolean;
  is_paused?: boolean;
  concurrency_limit?: number | null;
  auto_pause_on_failure?: boolean;
  failure_rate_threshold?: number | string | null;
  failure_rate_min_runs?: number | null;
  auto_paused_at?: string | null;
  auto_pause_details?: Record<string, unknown> | null;
  /** Runs started before this instant are ignored by auto-pause (set on resume). */
  auto_pause_eval_from?: string | null;
  retention_policy_override?: Record<string, unknown> | null;
  created_by?: string | null;
  updated_by?: string | null;
  created_at: string;
  updated_at: string;
};

const serializeJsonArrayForPgJsonColumn = (value: unknown): unknown => {
  // node-postgres treats JS arrays as Postgres arrays, not JSON, which breaks inserts into `json/jsonb` columns.
  // Serialize explicitly so Postgres receives valid JSON text (e.g. `[{"...": "..."}]`).
  return Array.isArray(value) ? JSON.stringify(value) : value;
};

const normalizeWorkflowDefinitionWrite = (
  data: Partial<WorkflowDefinitionRecord>
): Partial<WorkflowDefinitionRecord> => {
  const out: Partial<WorkflowDefinitionRecord> = { ...data };

  if ('validation_errors' in out) {
    out.validation_errors = serializeJsonArrayForPgJsonColumn(out.validation_errors) as any;
  }
  if ('validation_warnings' in out) {
    out.validation_warnings = serializeJsonArrayForPgJsonColumn(out.validation_warnings) as any;
  }

  return out;
};

const assertTenantId = (tenantId: string | null | undefined): string => {
  const normalized = String(tenantId ?? '').trim();
  if (!normalized) {
    throw new Error('tenant_id is required for workflow definition access');
  }
  return normalized;
};

function workflowDefinitions(
  knex: Knex,
  tenant: string,
): Knex.QueryBuilder<WorkflowDefinitionRecord, WorkflowDefinitionRecord[]> {
  return tenantDb(knex, tenant).table<WorkflowDefinitionRecord>('workflow_definitions');
}

const WorkflowDefinitionModelV2 = {
  create: async (knex: Knex, tenantId: string, data: Partial<WorkflowDefinitionRecord>): Promise<WorkflowDefinitionRecord> => {
    const tenant = assertTenantId(tenantId);
    return withTransaction(knex, async (trx) => {
      const normalized = normalizeWorkflowDefinitionWrite(data);
      const selection = await bindWorkflowTagSelections(trx, tenant, normalized.draft_definition ?? {}, normalized.created_by);
      const [record] = await workflowDefinitions(trx, tenant)
        .insert({
          ...normalized,
          draft_definition: selection.definition,
          tenant,
          is_system: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        })
        .returning('*');
      await writeWorkflowTagReferences(trx, tenant, WORKFLOW_DRAFT_TAG_REFERRER, record.workflow_id, selection.tagIds);
      return record;
    });
  },

  update: async (
    knex: Knex,
    tenantId: string,
    workflowId: string,
    data: Partial<WorkflowDefinitionRecord>,
    options?: {
      /**
       * Optimistic concurrency: only apply the update when the stored
       * draft_version still matches. When it doesn't, no row is written and
       * null is returned — the caller decides between 404 and 409.
       */
      expectedDraftVersion?: number;
    }
  ): Promise<WorkflowDefinitionRecord | null> => {
    const tenant = assertTenantId(tenantId);
    const normalized = normalizeWorkflowDefinitionWrite(data);
    delete (normalized as Record<string, unknown>).tenant_id;
    delete (normalized as Record<string, unknown>).tenant;
    const queryFor = (connection: Knex) => {
      const query = workflowDefinitions(connection, tenant).where({ workflow_id: workflowId });
      if (options?.expectedDraftVersion !== undefined) query.where({ draft_version: options.expectedDraftVersion });
      return query;
    };
    const write = async (connection: Knex) => {
      const [record] = await queryFor(connection)
        .update({ ...normalized, is_system: false, updated_at: new Date().toISOString() })
        .returning('*');
      return record ?? null;
    };

    if (!normalized.draft_definition) return write(knex);
    const draft = normalized.draft_definition;
    return withTransaction(knex, async (trx) => {
      if (!await queryFor(trx).select('workflow_id').forUpdate().first()) return null;
      const selection = await bindWorkflowTagSelections(trx, tenant, draft, normalized.updated_by);
      normalized.draft_definition = selection.definition;
      const record = await write(trx);
      if (record) {
        await writeWorkflowTagReferences(trx, tenant, WORKFLOW_DRAFT_TAG_REFERRER, workflowId, selection.tagIds);
      }
      return record;
    });
  },

  /** Releases the tags of a workflow that is being deleted, inside the deleting transaction. */
  releaseTags: async (trx: Knex.Transaction, tenantId: string, workflowId: string, versionIds: readonly string[]): Promise<void> => {
    const tenant = assertTenantId(tenantId);
    for (const versionId of versionIds) {
      await writeWorkflowTagReferences(trx, tenant, WORKFLOW_VERSION_TAG_REFERRER, versionId, null);
    }
    await writeWorkflowTagReferences(trx, tenant, WORKFLOW_DRAFT_TAG_REFERRER, workflowId, null);
  },

  getById: async (knex: Knex, tenantId: string, workflowId: string): Promise<WorkflowDefinitionRecord | null> => {
    const tenant = assertTenantId(tenantId);
    const record = await workflowDefinitions(knex, tenant)
      .where({ workflow_id: workflowId })
      .first();
    return record || null;
  },

  list: async (knex: Knex, tenantId: string): Promise<WorkflowDefinitionRecord[]> => {
    const tenant = assertTenantId(tenantId);
    return workflowDefinitions(knex, tenant).select('*');
  }
};

export default WorkflowDefinitionModelV2;
