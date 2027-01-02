import type { ComponentType } from 'react';
import type { ExternalEntityMapping, CreateMappingData, UpdateMappingData } from '@alga-psa/integrations/actions';

export type AccountingMappingEntityOption = {
  active?: boolean;
  rule?: import('@alga-psa/shared/billingClients/paymentTermRules').PaymentTermRule | null;
  id: string;
  name: string;
  /**
   * Label saved with the mapping (`metadata.externalDisplayName`) when `name`
   * is translated, so stored data does not depend on who saved it. Falls back
   * to `name` when absent.
   */
  storedName?: string;
  /**
   * Target-kind discriminator when the module offers more than one external
   * catalog (see AccountingMappingTargetConfig). Options without a kind are
   * shown regardless of the selected kind.
   */
  kind?: string;
  /**
   * Structured provider/Alga identifier (Xero item or account code, QBO item
   * id, Alga service SKU). Loaders populate it so the suggestion matcher never
   * has to parse it back out of the display `name`.
   */
  code?: string;
  /**
   * The entity's own name with no display decoration (no `[Product] ` /
   * `Item · ` prefix, no ` (CODE)` suffix). Loaders populate it for the same
   * reason as `code`. Falls back to `name` when absent.
   */
  baseName?: string;
};

export type AccountingMappingBulkCreateInput = {
  algaEntityId: string;
  externalEntityId: string;
  metadata?: Record<string, unknown> | null;
};

export type AccountingMappingBulkCreateResult = {
  algaEntityId: string;
  ok: boolean;
  mapping?: ExternalEntityMapping;
  error?: string;
};

export type AccountingMappingLoadResult = {
  mappings: ExternalEntityMapping[];
  algaEntities: AccountingMappingEntityOption[];
  externalEntities: AccountingMappingEntityOption[];
};

export type AccountingMappingContext = {
  /**
   * Canonical mapping identity the external entity is stored against (e.g.,
   * QBO realm id, Xero connection id). Optional so configurations that do not
   * require a realm/context can omit it.
   */
  realmId?: string | null;
  /**
   * Optional identifier used for authenticated API calls (e.g., Xero
   * connectionId, which for Xero is the same canonical identity as realmId).
   */
  connectionId?: string | null;
  /**
   * Human-readable value to display in forms when different from realmId.
   */
  realmDisplayValue?: string | null;
};

export type AccountingMappingOverrides = {
  loadData?: (context: AccountingMappingContext) => Promise<AccountingMappingLoadResult>;
  createMapping?: (
    context: AccountingMappingContext,
    data: CreateMappingData
  ) => Promise<unknown>;
  updateMapping?: (
    context: AccountingMappingContext,
    mappingId: string,
    data: UpdateMappingData
  ) => Promise<unknown>;
  deleteMapping?: (
    context: AccountingMappingContext,
    mappingId: string
  ) => Promise<unknown>;
};

export type AccountingMappingLabels = {
  tab: string;
  /** Optional description shown below the tab heading */
  description?: string;
  addButton: string;
  algaColumn: string;
  externalColumn: string;
  dialog: {
    addTitle: string;
    editTitle: string;
    algaField: string;
    externalField: string;
    /** Optional help text shown in the dialog */
    helpText?: string;
  };
  deleteConfirmation: {
    title: string;
    message: (names: { algaName?: string; externalName?: string }) => string;
    confirmLabel?: string;
    cancelLabel?: string;
  };
};

/**
 * Configuration for modules whose external side spans more than one provider
 * catalog (e.g. a Xero service maps to an Item or to a revenue Account). The
 * dialog renders an explicit kind chooser and filters the external options by
 * the chosen kind — the kind is a deliberate user decision, never inferred
 * from the shape of a code, because codes can collide across catalogs.
 */
export type AccountingMappingTargetConfig = {
  /** Dialog label for the kind chooser. */
  label: string;
  kinds: Array<{ id: string; label: string }>;
  /** Kind preselected when creating a new mapping. */
  defaultKindId: string;
  /** Kind persisted on a stored mapping row (legacy rows resolve to a default). */
  kindForMapping: (mapping: ExternalEntityMapping) => string;
  /** Catalog option id a stored mapping row corresponds to. */
  optionIdForMapping: (mapping: ExternalEntityMapping) => string;
  /**
   * Whether a mapping of this kind holds its target exclusively, i.e. the
   * server's unique index rejects a second mapping to the same target. The bulk
   * grid withholds only exclusively-held options from suggestions.
   */
  isExclusiveKind: (kindId: string) => boolean;
  /**
   * Copy rendered (table and edit dialog) when a stored mapping's target no
   * longer exists in the live catalog — the remediation prompt for invalid
   * legacy mappings.
   */
  invalidNotice: string;
};

export type AccountingMetadataField = {
  /** Metadata key the value is stored under. */
  key: string;
  label: string;
  placeholder?: string;
  helpText?: string;
  /** Column heading in the mappings table; defaults to `label`. */
  columnLabel?: string;
  required?: boolean;
};

export type AccountingMetadataConfig = {
  /**
    * If true, allow users to edit metadata as JSON.
    * Defaults to false.
    */
  enableJsonEditor?: boolean;
  /**
   * Named text inputs stored in the mapping's metadata, edited in the dialog
   * and shown as table columns. Other metadata keys are preserved on save.
   */
  fields?: AccountingMetadataField[];
};

export type AccountingMappingElementIds = {
  addButton?: string;
  bulkButton?: string;
  table?: string;
  dialog?: string;
  deleteDialogPrefix?: string;
  editMenuPrefix?: string;
  deleteMenuPrefix?: string;
};

/** Props the engine passes to a module's searched Alga-side selector. */
export type AccountingMappingAlgaPickerProps = {
  id: string;
  /** Selected Alga entity id, or '' for none. */
  value: string;
  onChange: (algaEntityId: string) => void;
  /** Entities that already hold a mapping; the engine never includes the edited mapping's own entity. */
  excludeIds: string[];
  placeholder: string;
};

/**
 * Alga side of a module whose entities are too many to list (clients): the dialog searches on the
 * server, the mappings table names only the mapped entities, and the full list is read only when the
 * user opens the bulk grid, whose rows are the unmapped entities themselves.
 */
export type AccountingMappingAlgaSearch = {
  Picker: ComponentType<AccountingMappingAlgaPickerProps>;
  /** Display options for the given ids (the mapped entities), sized by the ids, not the tenant. */
  resolve(ids: string[]): Promise<AccountingMappingEntityOption[]>;
  /** Every Alga entity. Called only when the bulk grid opens. */
  loadAll(context: AccountingMappingContext): Promise<AccountingMappingEntityOption[]>;
};

export type AccountingMappingUnmappedActiveWarning = {
  alertId: string;
  title: (count: number) => string;
  description: (regions: Array<{ id: string; name: string }>) => string;
  actionLabel?: string;
  tabBadge?: (count: number) => string;
  summaryAlertId?: string;
  summaryDescription?: (count: number) => string;
  summaryActionLabel?: string;
  /**
   * Optional lightweight DB-only loader so AccountingMappingManager can display
   * cross-tab warning badges/banners before this module's tab mounts (without
   * triggering external provider catalog API calls).
   */
  loadSummary?: (context: AccountingMappingContext) => Promise<{
    algaEntities: AccountingMappingEntityOption[];
    mappings: ExternalEntityMapping[];
  }>;
};

export interface AccountingMappingModule {
  id: string;
  adapterType: string;
  algaEntityType: string;
  externalEntityType: string;
  labels: AccountingMappingLabels;
  metadata?: AccountingMetadataConfig;
  /** Present when the external side spans multiple provider catalogs. */
  externalTarget?: AccountingMappingTargetConfig;
  /** Opt-in warning banner and cross-tab indicator for unmapped active entities. */
  unmappedActiveWarning?: AccountingMappingUnmappedActiveWarning;
  /**
   * The external value is typed by hand: file-based exports (QuickBooks CSV,
   * QuickBooks Desktop, Xero CSV) have no provider catalog to pick from. Bulk
   * mapping then renders a text input per row. Catalog-backed modules leave
   * this unset, so an empty or unavailable catalog never turns into free text.
   */
  manualExternalEntry?: boolean;
  overridesKey?: string;
  resolveOverrides?: (
    context: AccountingMappingContext
  ) => AccountingMappingOverrides | undefined;
  elements?: AccountingMappingElementIds;
  /**
   * Set when the Alga side is searched rather than listed. `load` then returns no `algaEntities`;
   * the engine resolves the mapped ones through `resolve` and loads the rest only for the bulk grid.
   */
  algaSearch?: AccountingMappingAlgaSearch;

  load(context: AccountingMappingContext): Promise<AccountingMappingLoadResult>;
  create(
    context: AccountingMappingContext,
    input: {
      algaEntityId: string;
      externalEntityId: string;
      metadata?: Record<string, unknown> | null;
    }
  ): Promise<ExternalEntityMapping>;
  update(
    context: AccountingMappingContext,
    mappingId: string,
    input: {
      externalEntityId: string;
      metadata?: Record<string, unknown> | null;
    }
  ): Promise<ExternalEntityMapping>;
  remove(context: AccountingMappingContext, mappingId: string): Promise<void>;
  /**
   * Optional one-request bulk create used by the bulk grid. Row-level failures
   * are reported in the results, never thrown. When absent the engine falls
   * back to sequential `create` calls with per-row error capture.
   */
  createMany?(
    context: AccountingMappingContext,
    inputs: AccountingMappingBulkCreateInput[]
  ): Promise<AccountingMappingBulkCreateResult[]>;
}
