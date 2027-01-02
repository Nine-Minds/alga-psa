import type { z } from 'zod';
import type { ListViewKey, ListViewSettings } from '@alga-psa/types';
import { buildListViewSettingsSchema } from './settingsSchema';
import { ticketListViewFiltersSchema } from './definitions/tickets';
import {
  TICKET_FILTERS_SCHEMA_VERSION,
  legacyTagTexts,
  migrateTicketFilters,
  type TicketFilterMigrationContext,
} from './ticketFilterMigration';
import { PROJECT_FILTERS_SCHEMA_VERSION, projectListViewFiltersSchema } from './definitions/projects';
import type { DroppedReferenceCollector } from './adapterHelpers';
import { clientListViewFiltersSchema } from './definitions/clients';
import { contactListViewFiltersSchema } from './definitions/contacts';
import { assetListViewFiltersSchema } from './definitions/assets';
import { userActivityListViewFiltersSchema } from './definitions/userActivities';

/**
 * The server half of a list's participation in named views: who may read it,
 * what may be written for it, and how older documents are upgraded.
 *
 * The client half (capture / apply / sanitize / differs) is the list's
 * `ListViewAdapter`, which lives with the list screen.
 */
export interface ListViewDefinition {
  listKey: ListViewKey;
  /** Holding this permission is what makes the list — and its shared views — visible. */
  readPermission: { resource: string; action: string };
  /** Strict write schema for the full envelope. */
  settingsSchema: z.ZodTypeAny;
  /** Version written with every save. */
  schemaVersion: number;
  /**
   * Upgrades a document stored under an older `schema_version`. Pure and synchronous; anything that
   * needs the database arrives through `context`, which `prepareMigration` fills.
   */
  migrate?: (settings: ListViewSettings, fromVersion: number, context?: ListViewMigrationContext, dropped?: DroppedReferenceCollector) => ListViewSettings;
  /** Resolves, once per read, whatever lookups `migrate` needs for the given stored documents. */
  prepareMigration?: (
    documents: ListViewSettings[],
    lookups: ListViewMigrationLookups,
  ) => Promise<ListViewMigrationContext>;
}

export interface ListViewMigrationContext extends TicketFilterMigrationContext {
  projectTagIdsByText?: ReadonlyMap<string, string>;
}

/** Tenant-scoped lookups the action layer offers to `prepareMigration`. */
export interface ListViewMigrationLookups {
  /** Ticket tag definition ids by tag text. */
  ticketTagIdsByText(texts: string[]): Promise<Map<string, string>>;
  projectTagIdsByText(texts: string[]): Promise<Map<string, string>>;
}

export interface ListViewDefinitionOptions {
  schemaVersion?: number;
  migrate?: ListViewDefinition['migrate'];
  prepareMigration?: ListViewDefinition['prepareMigration'];
}

function define(
  listKey: ListViewKey,
  readPermission: ListViewDefinition['readPermission'],
  filtersSchema: z.ZodTypeAny,
  options: ListViewDefinitionOptions = {},
): ListViewDefinition {
  return {
    listKey,
    readPermission,
    settingsSchema: buildListViewSettingsSchema(filtersSchema),
    schemaVersion: options.schemaVersion ?? 1,
    ...(options.migrate ? { migrate: options.migrate } : {}),
    ...(options.prepareMigration ? { prepareMigration: options.prepareMigration } : {}),
  };
}

const LIST_VIEW_DEFINITIONS: Record<ListViewKey, ListViewDefinition> = {
  tickets: define('tickets', { resource: 'ticket', action: 'read' }, ticketListViewFiltersSchema, {
    schemaVersion: TICKET_FILTERS_SCHEMA_VERSION,
    migrate: (settings, fromVersion, context) => ({
      ...settings,
      filters: migrateTicketFilters(settings.filters as Record<string, unknown> | undefined, fromVersion, context),
    }) as ListViewSettings,
    prepareMigration: async (documents, lookups) => {
      const texts = Array.from(new Set(documents.flatMap((doc) => legacyTagTexts(doc.filters))));
      return { tagIdsByText: texts.length > 0 ? await lookups.ticketTagIdsByText(texts) : new Map() };
    },
  }),
  projects: define('projects', { resource: 'project', action: 'read' }, projectListViewFiltersSchema, {
    schemaVersion: PROJECT_FILTERS_SCHEMA_VERSION,
    prepareMigration: async (documents, lookups) => {
      const texts = Array.from(new Set(documents.flatMap((doc) => legacyTagTexts(doc.filters))));
      return { projectTagIdsByText: texts.length > 0 ? await lookups.projectTagIdsByText(texts) : new Map() };
    },
    migrate: (settings, _fromVersion, context, dropped) => {
      const tagIdsByText = context?.projectTagIdsByText;
      if (!settings.filters || !tagIdsByText) return settings;
      const { tags, ...filters } = settings.filters;
      if (tags === undefined) return settings;
      const texts = legacyTagTexts({ tags });
      const resolved = texts.map((text) => tagIdsByText.get(text)).filter((id): id is string => id !== undefined);
      dropped?.recordDropped('tags', texts.length - resolved.length);
      return { ...settings, filters: { ...filters, ...(resolved.length > 0 ? { tagIds: [...new Set(resolved)] } : {}) } };
    },
  }),
  clients: define('clients', { resource: 'client', action: 'read' }, clientListViewFiltersSchema),
  contacts: define('contacts', { resource: 'contact', action: 'read' }, contactListViewFiltersSchema),
  assets: define('assets', { resource: 'asset', action: 'read' }, assetListViewFiltersSchema),
  // The page itself asks for no permission; whoever lacks this one keeps the page without saved views.
  user_activities: define('user_activities', { resource: 'user_schedule', action: 'read' }, userActivityListViewFiltersSchema),
};

export function isListViewKey(value: unknown): value is ListViewKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(LIST_VIEW_DEFINITIONS, value);
}

/** The definition for a list key; `null` for anything the registry does not know. */
export function getListViewDefinition(listKey: unknown): ListViewDefinition | null {
  return isListViewKey(listKey) ? LIST_VIEW_DEFINITIONS[listKey] : null;
}

/** Brings a stored document up to the definition's current version. */
export function migrateListViewSettings(
  definition: ListViewDefinition,
  settings: ListViewSettings,
  storedVersion: number,
  context?: ListViewMigrationContext,
  dropped?: DroppedReferenceCollector,
): ListViewSettings {
  if (storedVersion >= definition.schemaVersion || !definition.migrate) {
    return settings;
  }
  return definition.migrate(settings, storedVersion, context, dropped);
}

/** `user_preferences.setting_name` holding a user's default view for a list. */
export function listViewDefaultPreferenceKey(listKey: ListViewKey): string {
  return `listViews.default.${listKey}`;
}

/** URL query parameter carrying the applied view. */
export const LIST_VIEW_URL_PARAM = 'view';

/** `?view=none`: no view, chosen on purpose. Without it the personal default would come back. */
export const NO_LIST_VIEW = 'none';
