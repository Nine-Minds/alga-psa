import { AMP_LINK_TARGETS, type AmpEntityType } from '@alga-psa/migration-spec';

export const DOCUMENT_TARGET_TYPES: Record<string, AmpEntityType> = {
  ...Object.fromEntries(AMP_LINK_TARGETS.map(entity => [entity, entity])),
  team: 'teams',
  tenant: 'workspaces', ticket: 'tickets', client: 'organizations', contact: 'contacts', asset: 'assets', user: 'people',
  project: 'projects', project_task: 'work_items', document: 'documents', interaction: 'interactions',
  schedule_entry: 'calendar_entries', kb_article: 'knowledge_articles',
};
