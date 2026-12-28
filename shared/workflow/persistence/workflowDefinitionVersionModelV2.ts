import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';

import { bindWorkflowTagSelections, WORKFLOW_VERSION_TAG_REFERRER, writeWorkflowTagReferences } from './workflowTagReferences';
import type { WorkflowTagBindings } from '../runtime/actions/workflowTagMappings';

export type WorkflowDefinitionVersionRecord = {
  version_id: string;
  workflow_id: string;
  // uuid Citus distribution column (backfilled from the parent definition).
  tenant?: string | null;
  version: number;
  definition_json: Record<string, unknown>;
  legacy_tag_bindings?: { by_literal: WorkflowTagBindings; draft_comparison_digest: string } | null;
  payload_schema_json?: Record<string, unknown> | null;
  validation_status?: string | null;
  validation_errors?: Record<string, unknown>[] | null;
  validation_warnings?: Record<string, unknown>[] | null;
  validated_at?: string | null;
  published_by?: string | null;
  published_at?: string | null;
  created_at: string;
  updated_at: string;
};

const serializeJsonArrayForPgJsonColumn = (value: unknown): unknown => {
  // node-postgres treats JS arrays as Postgres arrays, not JSON, which breaks inserts into `json/jsonb` columns.
  // Serialize explicitly so Postgres receives valid JSON text (e.g. `[{"...": "..."}]`).
  return Array.isArray(value) ? JSON.stringify(value) : value;
};

const normalizeWorkflowDefinitionVersionWrite = (
  data: Partial<WorkflowDefinitionVersionRecord>
): Partial<WorkflowDefinitionVersionRecord> => {
  const out: Partial<WorkflowDefinitionVersionRecord> = { ...data };

  if ('validation_errors' in out) {
    out.validation_errors = serializeJsonArrayForPgJsonColumn(out.validation_errors) as any;
  }
  if ('validation_warnings' in out) {
    out.validation_warnings = serializeJsonArrayForPgJsonColumn(out.validation_warnings) as any;
  }

  return out;
};

function workflowDefinitionVersions(
  knex: Knex,
  tenant?: string | null,
): Knex.QueryBuilder<WorkflowDefinitionVersionRecord, WorkflowDefinitionVersionRecord[]> {
  return tenant
    ? tenantDb(knex, tenant).table<WorkflowDefinitionVersionRecord>('workflow_definition_versions')
    : tenantDb(knex, '__workflow_definition_version_unscoped__').unscoped<WorkflowDefinitionVersionRecord>(
      'workflow_definition_versions',
      'workflow definition version model supports legacy workflow_id/version lookups before the tenant is resolved'
    );
}

const WorkflowDefinitionVersionModelV2 = {
  create: async (knex: Knex, data: Partial<WorkflowDefinitionVersionRecord>): Promise<WorkflowDefinitionVersionRecord> => {
    const normalized = normalizeWorkflowDefinitionVersionWrite(data);
    const write = async (connection: Knex) => {
      const [record] = await workflowDefinitionVersions(connection, data.tenant)
        .insert({ ...normalized, created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .returning('*');
      return record;
    };
    const { tenant, definition_json } = normalized;
    if (!definition_json) return write(knex);
    if (!tenant) throw new Error('Tenant is required to publish a workflow definition');
    return withTransaction(knex, async (trx) => {
      const selection = await bindWorkflowTagSelections(trx, tenant, definition_json, normalized.published_by);
      normalized.definition_json = selection.definition;
      const record = await write(trx);
      await writeWorkflowTagReferences(trx, tenant, WORKFLOW_VERSION_TAG_REFERRER, record.version_id, selection.tagIds);
      return record;
    });
  },

  update: async (
    knex: Knex,
    workflowId: string,
    version: number,
    data: Partial<WorkflowDefinitionVersionRecord>,
    tenant?: string | null
  ): Promise<WorkflowDefinitionVersionRecord> => {
    if ('definition_json' in data || 'legacy_tag_bindings' in data) {
      throw new Error('Published workflow definitions and their tag bindings are immutable');
    }
    const normalized = normalizeWorkflowDefinitionVersionWrite(data);
    const [record] = await workflowDefinitionVersions(knex, tenant ?? data.tenant)
      .where({ workflow_id: workflowId, version })
      .update({
        ...normalized,
        updated_at: new Date().toISOString()
      })
      .returning('*');
    return record;
  },

  getByWorkflowAndVersion: async (
    knex: Knex,
    workflowId: string,
    version: number,
    tenant?: string | null
  ): Promise<WorkflowDefinitionVersionRecord | null> => {
    const record = await workflowDefinitionVersions(knex, tenant)
      .where({ workflow_id: workflowId, version })
      .first();
    return record || null;
  },

  listByWorkflow: async (
    knex: Knex,
    workflowId: string,
    tenant?: string | null
  ): Promise<WorkflowDefinitionVersionRecord[]> => {
    return workflowDefinitionVersions(knex, tenant)
      .where({ workflow_id: workflowId })
      .orderBy('version', 'desc');
  }
};

export default WorkflowDefinitionVersionModelV2;
