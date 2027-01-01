import type { InputMapping } from '../types';
import type { WorkflowTagValue } from './workflowTagValues';

export const GENERIC_WORKFLOW_TAG_TYPES = [
  'ticket', 'client', 'contact', 'project_task', 'document', 'knowledge_base_article', 'opportunity',
] as const;

const TAG_TYPES = {
  'clients.create': ['client'],
  'clients.search': ['client'],
  'contacts.create': ['contact'],
  'projects.search_tasks': ['project_task'],
  'tickets.update_fields': ['ticket'],
  'tags.add': GENERIC_WORKFLOW_TAG_TYPES,
  'tags.remove': GENERIC_WORKFLOW_TAG_TYPES,
  'clients.add_tag': ['client'],
  'contacts.add_tag': ['contact'],
  'contacts.search': ['contact'],
  'projects.add_tag': ['project'],
  'projects.add_task_tag': ['project_task'],
  'crm.tag_activity': ['ticket', 'contact', 'client'],
  'tickets.create': ['ticket'],
} as const;

export type WorkflowTagType = (typeof TAG_TYPES)[keyof typeof TAG_TYPES][number];
export type WorkflowTagBindings = Record<string, Exclude<WorkflowTagValue, string>>;

export function workflowTagTypes(actionId: string, entityType?: unknown): readonly WorkflowTagType[] | undefined {
  if (!Object.hasOwn(TAG_TYPES, actionId)) return undefined;
  const types: readonly WorkflowTagType[] = TAG_TYPES[actionId as keyof typeof TAG_TYPES];
  return isGenericWorkflowTagAction(actionId) && typeof entityType === 'string'
    ? types.filter((type) => type === entityType)
    : types;
}

export const WORKFLOW_TAG_TARGET_MISMATCH = 'Remove and re-add the affected tags to select definitions for the current target type(s).';

const WORKFLOW_TAG_ERRORS = {
  WORKFLOW_TAG_TARGET_MISMATCH,
  WORKFLOW_TAG_INVALID_NAME: 'A tag name isn’t valid. Use up to 50 characters: unaccented letters, numbers, spaces, and common punctuation.',
  WORKFLOW_TAG_DEFINITION_DELETED: 'A selected tag no longer exists. Remove each tag marked “Unavailable tag”, add a current tag, and try again.',
};

export type WorkflowTagErrorCode = keyof typeof WORKFLOW_TAG_ERRORS;

/** A workflow refused because of its tags. Callers branch on `code`; the message is the untranslated fallback. */
export class WorkflowTagError extends Error {
  constructor(readonly code: WorkflowTagErrorCode) {
    super(WORKFLOW_TAG_ERRORS[code]);
    this.name = 'WorkflowTagError';
  }
}

export function isWorkflowTagError(error: unknown): error is WorkflowTagError {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    && Object.hasOwn(WORKFLOW_TAG_ERRORS, error.code);
}

export function workflowTagSelectionMatchesTypes(
  tagIds: Record<string, unknown>,
  types: readonly WorkflowTagType[],
): boolean {
  return Object.keys(tagIds).length === types.length && types.every((type) => Object.hasOwn(tagIds, type));
}

export function isGenericWorkflowTagAction(actionId: string): boolean {
  return actionId === 'tags.add' || actionId === 'tags.remove';
}

export function workflowTagContainer(actionId: string): 'filters' | 'patch' | undefined {
  if (actionId === 'tickets.update_fields') return 'patch';
  if (['clients.search', 'contacts.search', 'projects.search_tasks'].includes(actionId)) return 'filters';
}

export function workflowTagBindingKey(actionId: string, label: string, mapping: InputMapping): string {
  return JSON.stringify(isGenericWorkflowTagAction(actionId)
    ? [actionId, label, workflowTagTypes(actionId, mapping.entity_type)]
    : [actionId, label]);
}

export function workflowTagArray(actionId: string, mapping: InputMapping): unknown[] | undefined {
  if (!workflowTagTypes(actionId)) return undefined;
  const container = workflowTagContainer(actionId);
  const object = (container ? mapping[container] : mapping) as
    { tags?: unknown; $expr?: unknown; $secret?: unknown } | undefined;
  if (object?.$expr !== undefined || object?.$secret !== undefined) return undefined;
  return Array.isArray(object?.tags) ? object.tags : undefined;
}

export function bindLegacyWorkflowTags(actionId: string, mapping: InputMapping, bindings: WorkflowTagBindings): InputMapping {
  return mapWorkflowTagArray(actionId, mapping, (value) => typeof value === 'string'
    ? bindings[workflowTagBindingKey(actionId, value, mapping)] ?? value
    : value);
}

/** Maps each tag of the step. A tag mapped to `undefined` is left out. */
export function mapWorkflowTagArray(actionId: string, mapping: InputMapping, map: (value: unknown) => unknown): InputMapping {
  const tags = workflowTagArray(actionId, mapping);
  if (!tags) return mapping;
  const replace = tags.map(map).filter((tag) => tag !== undefined);
  const container = workflowTagContainer(actionId);
  return container
    ? { ...mapping, [container]: { ...(mapping[container] as object), tags: replace } } as InputMapping
    : { ...mapping, tags: replace } as InputMapping;
}
