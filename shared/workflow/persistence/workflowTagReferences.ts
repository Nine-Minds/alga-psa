import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { deleteOrphanedTagDefinitions, deleteTagReferences, replaceTagReferences } from '../../models/tagReferences';
import { TagModel, UnknownTagDefinitionError, validateTagText } from '../../models/tagModel';
import type { InputMapping } from '../runtime/types';
import {
  bindLegacyWorkflowTags, isGenericWorkflowTagAction, mapWorkflowTagArray, workflowTagArray, workflowTagBindingKey, workflowTagTypes,
  WorkflowTagError, workflowTagSelectionMatchesTypes, type WorkflowTagBindings, type WorkflowTagType,
} from '../runtime/actions/workflowTagMappings';
import { crmTagTextSchema, workflowTagReferenceSchema } from '../runtime/actions/workflowTagValues';
import { z } from 'zod';

export const WORKFLOW_DRAFT_TAG_REFERRER = 'workflow_draft';
export const WORKFLOW_VERSION_TAG_REFERRER = 'workflow_version';

export async function bindWorkflowTagSelections(
  trx: Knex.Transaction,
  tenant: string,
  source: Record<string, unknown>,
  actor?: string | null,
): Promise<{ definition: Record<string, unknown>; tagIds: string[] }> {
  const definition = structuredClone(source);
  const bindings: WorkflowTagBindings = {};
  const selected = new Map<WorkflowTagType, Set<string>>();

  const resolveLabel = async (actionId: string, type: WorkflowTagType, label: string) => {
    if ((isGenericWorkflowTagAction(actionId) || actionId === 'tickets.update_fields') && type !== 'project') {
      const definitions = await TagModel.getTagDefinitionsByType(type, tenant, trx);
      const existing = definitions.reverse().find((tag) => tag.tag_text.toLowerCase() === label.toLowerCase());
      if (existing) return existing.tag_id;
    }
    return (await TagModel.getOrCreateTagDefinition(label, type, tenant, trx, { created_by: actor })).tag_id;
  };

  for (const config of workflowTagConfigs(definition.steps)) {
    const { actionId, inputMapping } = config;
    const types = workflowTagTypes(actionId, inputMapping.entity_type)!;
    const portable = new Map<unknown, unknown>();
    for (const tag of workflowTagArray(actionId, inputMapping) ?? []) {
      if (typeof tag === 'string' && tag.trim()) {
        if (actionId === 'crm.tag_activity' && !crmTagTextSchema.safeParse(tag).success) continue;
        if ((actionId === 'tags.add' || actionId === 'tickets.update_fields') && !validateTagText(tag).valid) {
          throw new WorkflowTagError('WORKFLOW_TAG_INVALID_NAME');
        }
        const key = workflowTagBindingKey(actionId, tag, inputMapping);
        if (!bindings[key]) {
          const tag_ids: Record<string, string> = {};
          for (const type of types) {
            tag_ids[type] = await resolveLabel(actionId, type, tag.trim());
          }
          if (Object.keys(tag_ids).length) bindings[key] = { tag_ids };
        }
      } else if (tag && typeof tag === 'object' && 'tag_labels' in tag) {
        const labels = z.record(z.string(), z.string().trim().min(1)).parse(tag.tag_labels);
        const tag_ids: Record<string, string> = {};
        for (const [type, label] of Object.entries(labels)) {
          const scopedType = types.find((allowed) => allowed === type);
          if (!scopedType) throw new WorkflowTagError('WORKFLOW_TAG_TARGET_MISMATCH');
          if ((actionId === 'tags.add' || actionId === 'tickets.update_fields') && !validateTagText(label).valid) {
            throw new WorkflowTagError('WORKFLOW_TAG_INVALID_NAME');
          }
          tag_ids[type] = (await TagModel.getOrCreateTagDefinition(label, scopedType, tenant, trx, { created_by: actor })).tag_id;
        }
        portable.set(tag, { tag_ids });
      }
    }
    const mapped = mapWorkflowTagArray(actionId, inputMapping, (value) => portable.get(value) ?? value);
    config.inputMapping = bindLegacyWorkflowTags(actionId, mapped, bindings);
    for (const value of workflowTagArray(actionId, config.inputMapping) ?? []) {
      if (!value || typeof value !== 'object' || !('tag_ids' in value)) continue;
      const { tag_ids } = workflowTagReferenceSchema.parse(value);
      if (!workflowTagSelectionMatchesTypes(tag_ids, types)) throw new WorkflowTagError('WORKFLOW_TAG_TARGET_MISMATCH');
      for (const type of types) {
        const ids = selected.get(type) ?? new Set<string>();
        ids.add(tag_ids[type]);
        selected.set(type, ids);
      }
    }
  }
  const tagIds: string[] = [];
  for (const [type, ids] of [...selected.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const rows = await TagModel.getDefinitionsByIds(trx, tenant, type, [...ids], true).catch((error) => {
      throw error instanceof UnknownTagDefinitionError ? new WorkflowTagError('WORKFLOW_TAG_DEFINITION_DELETED') : error;
    });
    tagIds.push(...rows.map((row) => row.tag_id));
  }
  return { definition, tagIds };
}

function* workflowTagConfigs(steps: unknown): Generator<{ actionId: string; inputMapping: InputMapping }> {
  if (!Array.isArray(steps)) return;
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'action.call') {
      const config = step.config;
      if (config?.inputMapping && workflowTagTypes(config.actionId)) yield config;
    } else {
      for (const branch of ['then', 'else', 'body', 'try', 'catch']) yield* workflowTagConfigs(step[branch]);
    }
  }
}

/** Workflow bundles and workspace transfers move between tenants. Exchange typed names at the boundary. A deleted tag has no name and is left out. */
export async function exportWorkflowTagSelections(
  knex: Knex,
  tenant: string,
  source: Record<string, unknown>,
  bindings: WorkflowTagBindings = {},
): Promise<Record<string, unknown>> {
  const definition = structuredClone(source);
  const configs = [...workflowTagConfigs(definition.steps)];
  if (!configs.length) return definition;
  const ids = new Set<string>();
  for (const config of configs) {
    config.inputMapping = bindLegacyWorkflowTags(config.actionId, config.inputMapping, bindings);
    for (const value of workflowTagArray(config.actionId, config.inputMapping) ?? []) {
      if (value && typeof value === 'object' && 'tag_ids' in value) {
        for (const id of Object.values(workflowTagReferenceSchema.parse(value).tag_ids)) ids.add(id);
      }
    }
  }
  if (!ids.size) return definition;
  const definitions = await tenantDb(knex, tenant).table('tag_definitions')
    .whereIn('tag_id', [...ids]).select('tag_id', 'tag_text', 'tagged_type');
  const byId = new Map(definitions.map((row) => [row.tag_id, row]));
  for (const config of configs) {
    config.inputMapping = mapWorkflowTagArray(config.actionId, config.inputMapping, (value) => {
      if (!value || typeof value !== 'object' || !('tag_ids' in value)) return value;
      const selected = Object.entries(workflowTagReferenceSchema.parse(value).tag_ids);
      const labels = selected.flatMap(([type, id]) => {
        const tag = byId.get(id);
        return tag?.tagged_type === type ? [[type, tag.tag_text]] : [];
      });
      if (!labels.length) return undefined;
      const names = new Set(labels.map(([, label]) => label));
      return names.size === 1 && selected.length === workflowTagTypes(config.actionId, config.inputMapping.entity_type)?.length
        ? labels[0][1]
        : { tag_labels: Object.fromEntries(labels) };
    });
  }
  return definition;
}

export async function writeWorkflowTagReferences(
  trx: Knex.Transaction,
  tenant: string,
  type: string,
  id: string,
  tagIds: string[] | null,
): Promise<void> {
  const previous = await tenantDb(trx, tenant).table('tag_references')
    .where({ referrer_type: type, referrer_id: id }).pluck<string>('tag_id');
  if (tagIds) await replaceTagReferences(trx, tenant, type, id, tagIds);
  else await deleteTagReferences(trx, tenant, type, id);
  await deleteOrphanedTagDefinitions(trx, tenant, previous.filter((tagId) => !tagIds?.includes(tagId)));
}
