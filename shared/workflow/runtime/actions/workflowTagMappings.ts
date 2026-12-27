import type { InputMapping } from '../types';
import type { WorkflowTagValue } from './workflowTagValues';

const TAG_TYPES = {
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

export function workflowTagTypes(actionId: string): readonly WorkflowTagType[] | undefined {
  return Object.hasOwn(TAG_TYPES, actionId) ? TAG_TYPES[actionId as keyof typeof TAG_TYPES] : undefined;
}

export function workflowTagBindingKey(actionId: string, label: string): string {
  return JSON.stringify([actionId, label]);
}

export function workflowTagArray(actionId: string, mapping: InputMapping): unknown[] | undefined {
  if (!workflowTagTypes(actionId)) return undefined;
  const filters = mapping.filters as { tags?: unknown; $expr?: unknown; $secret?: unknown } | undefined;
  const value = actionId === 'contacts.search'
    ? (filters?.$expr === undefined && filters?.$secret === undefined ? filters?.tags : undefined)
    : mapping.tags;
  return Array.isArray(value) ? value : undefined;
}

export function bindLegacyWorkflowTags(actionId: string, mapping: InputMapping, bindings: WorkflowTagBindings): InputMapping {
  return mapWorkflowTagArray(actionId, mapping, (value) => typeof value === 'string'
    ? bindings[workflowTagBindingKey(actionId, value)] ?? value
    : value);
}

export function mapWorkflowTagArray(actionId: string, mapping: InputMapping, map: (value: unknown) => unknown): InputMapping {
  const tags = workflowTagArray(actionId, mapping);
  if (!tags) return mapping;
  const replace = tags.map(map);
  return actionId === 'contacts.search'
    ? { ...mapping, filters: { ...(mapping.filters as object), tags: replace } } as InputMapping
    : { ...mapping, tags: replace } as InputMapping;
}
