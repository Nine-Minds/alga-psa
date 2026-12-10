/**
 * Hudu contact-sync configuration (client-safe, Phase 3).
 *
 * Owns the `hudu_integrations.settings.contact_sync` jsonb contract plus the
 * pure helpers around it: normalize/parse, the Hudu-layout-field → AlgaPSA
 * contact-field suggestion heuristic, and the field-map readers both sync
 * directions share.
 *
 * Deliberately free of knex / `./huduIntegrationRepository` (and therefore
 * `@alga-psa/db`) so the settings UI can import the constants and types without
 * dragging the server db chain into the browser bundle. The knex-level get/set
 * live in `./contactSyncSettings`.
 *
 * FIELD-MAP WIRE FORMAT: values are Hudu field LABELS verbatim, not derived
 * keys. Hudu's `custom_fields=` setter matches `label.tr('_',' ').downcase`
 * against the layout label, so a snake_case key silently misses any punctuated
 * label ("Office Phone number (DID)"). Reading a Hudu payload still normalizes
 * labels via deriveAssetFieldKey, where normalization is what we want.
 */

import type { HuduAssetLayoutFieldDef } from './contracts';

export const HUDU_CONTACT_SYNC_KEY = 'contact_sync' as const;

/** AlgaPSA contact fields the Hudu sync can carry. */
export const HUDU_CONTACT_FIELDS = ['email', 'phone', 'role', 'notes'] as const;

export type HuduContactField = (typeof HUDU_CONTACT_FIELDS)[number];

/** Sync direction, shared by the contact and KB phases. */
export const HUDU_SYNC_DIRECTIONS = ['pull', 'push', 'two_way'] as const;

export type HuduSyncDirection = (typeof HUDU_SYNC_DIRECTIONS)[number];

/**
 * What a deactivation on one side does to the other: `mirror` propagates it
 * (Hudu archived ⇒ contact is_inactive; contact inactive ⇒ Hudu archived),
 * `ignore` only flags the mapping stale and leaves both records alone.
 */
export const HUDU_DEACTIVATION_POLICIES = ['mirror', 'ignore'] as const;

export type HuduDeactivationPolicy = (typeof HUDU_DEACTIVATION_POLICIES)[number];

/**
 * The side an operator can keep when resolving a parked two-way conflict.
 *
 * This is NOT a setting. When both sides changed since the last sync the sync
 * writes nothing at all and parks the link as a pending conflict; a human then
 * picks one of these through resolveHuduContactConflict /
 * resolveHuduKbConflict. An auto-pick policy ("AlgaPSA wins") silently
 * destroyed the other side's edit on a schedule nobody was watching.
 */
export const HUDU_CONFLICT_RESOLUTIONS = ['alga', 'hudu'] as const;

export type HuduConflictResolution = (typeof HUDU_CONFLICT_RESOLUTIONS)[number];

export function isHuduConflictResolution(value: unknown): value is HuduConflictResolution {
  return (
    typeof value === 'string' && (HUDU_CONFLICT_RESOLUTIONS as readonly string[]).includes(value)
  );
}

export type HuduContactFieldMap = Partial<Record<HuduContactField, string>>;

export interface HuduContactSyncSettings {
  enabled: boolean;
  direction: HuduSyncDirection;
  /**
   * Layouts the contact sync reads. Empty ⇒ fall back to every layout
   * designated `contacts` in settings.asset_layout_type_map.
   */
  layout_ids: number[];
  /** AlgaPSA contact field → Hudu field label. */
  field_map: HuduContactFieldMap;
  deactivation: HuduDeactivationPolicy;
}

/** Contacts default to push: Entra authors them in AlgaPSA, Hudu mirrors. */
export const DEFAULT_HUDU_CONTACT_SYNC: HuduContactSyncSettings = {
  enabled: false,
  direction: 'push',
  layout_ids: [],
  field_map: {},
  deactivation: 'mirror',
};

export function isHuduSyncDirection(value: unknown): value is HuduSyncDirection {
  return typeof value === 'string' && (HUDU_SYNC_DIRECTIONS as readonly string[]).includes(value);
}

export function isHuduContactField(value: unknown): value is HuduContactField {
  return typeof value === 'string' && (HUDU_CONTACT_FIELDS as readonly string[]).includes(value);
}

function normalizeLayoutIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  for (const raw of value) {
    const id = Number(raw);
    if (Number.isFinite(id) && id > 0) seen.add(Math.floor(id));
  }
  return [...seen].sort((a, b) => a - b);
}

export function normalizeHuduContactFieldMap(value: unknown): HuduContactFieldMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const map: HuduContactFieldMap = {};
  for (const [field, label] of Object.entries(value as Record<string, unknown>)) {
    if (!isHuduContactField(field)) continue;
    const trimmed = typeof label === 'string' ? label.trim() : '';
    if (trimmed) map[field] = trimmed;
  }
  return map;
}

/** Coerce an arbitrary jsonb value into a complete, valid settings object. */
export function normalizeHuduContactSync(value: unknown): HuduContactSyncSettings {
  const raw = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<
    string,
    unknown
  >;
  return {
    enabled: raw.enabled === true,
    direction: isHuduSyncDirection(raw.direction) ? raw.direction : DEFAULT_HUDU_CONTACT_SYNC.direction,
    layout_ids: normalizeLayoutIds(raw.layout_ids),
    field_map: normalizeHuduContactFieldMap(raw.field_map),
    deactivation: (HUDU_DEACTIVATION_POLICIES as readonly string[]).includes(raw.deactivation as string)
      ? (raw.deactivation as HuduDeactivationPolicy)
      : DEFAULT_HUDU_CONTACT_SYNC.deactivation,
  };
}

/** Read + shape-check contact_sync out of a hudu_integrations.settings blob. */
export function parseHuduContactSync(
  settings: Record<string, unknown> | null | undefined
): HuduContactSyncSettings {
  return normalizeHuduContactSync(settings?.[HUDU_CONTACT_SYNC_KEY]);
}

// ============ Layout scope ============

/**
 * Layouts the contact sync READS: explicit `layout_ids` win so an admin can
 * narrow the sync without un-designating a layout, otherwise every layout
 * designated `contacts` in the asset-layout map.
 */
export function effectiveHuduContactLayoutIds(
  settings: Pick<HuduContactSyncSettings, 'layout_ids'>,
  designatedLayoutIds: number[]
): number[] {
  return settings.layout_ids.length > 0 ? settings.layout_ids : designatedLayoutIds;
}

/**
 * Layouts the ASSET import must leave alone: the designated ones, plus the
 * layouts an ENABLED contact sync explicitly reads.
 *
 * An explicitly picked layout that was never designated used to be read as
 * People by the contact sync AND imported as devices by the asset import — one
 * person, two records, and no delete path for either. The contact sync's own
 * scope is therefore what the import honours, not the designation alone. A
 * DISABLED contact sync reads nothing, so its picks never block an import.
 */
export function huduContactOwnedLayoutIds(
  settings: Pick<HuduContactSyncSettings, 'enabled' | 'layout_ids'>,
  designatedLayoutIds: number[]
): number[] {
  const owned = new Set(designatedLayoutIds);
  if (settings.enabled) {
    for (const layoutId of settings.layout_ids) owned.add(layoutId);
  }
  return [...owned];
}

/** Whether a direction reads from Hudu into AlgaPSA. */
export function directionPulls(direction: HuduSyncDirection): boolean {
  return direction === 'pull' || direction === 'two_way';
}

/** Whether a direction writes from AlgaPSA into Hudu. */
export function directionPushes(direction: HuduSyncDirection): boolean {
  return direction === 'push' || direction === 'two_way';
}

// ============ Field-map suggestion heuristic ============

/**
 * Label keyword rules, first hit wins per contact field. Ordered so the more
 * specific phone label ("Cell"/"Mobile") beats the generic "Phone" — an office
 * DID is a worse default for a contact's single phone than a mobile.
 */
const LABEL_RULES: Array<{ field: HuduContactField; keywords: string[] }> = [
  { field: 'email', keywords: ['email', 'e-mail', 'mail address'] },
  { field: 'phone', keywords: ['cell', 'mobile'] },
  { field: 'role', keywords: ['title', 'role', 'job'] },
  { field: 'notes', keywords: ['note'] },
  { field: 'phone', keywords: ['phone', 'telephone'] },
];

/** Hudu field types that imply a contact field when no label keyword matches. */
const TYPE_FALLBACKS: Record<string, HuduContactField> = {
  email: 'email',
  phone: 'phone',
};

/**
 * Suggest a field map from a Hudu layout's field definitions. Position-ordered
 * so the layout's own ordering breaks ties; a contact field is claimed by at
 * most one Hudu label, and a label by at most one contact field.
 */
export function suggestHuduContactFieldMap(
  fields: HuduAssetLayoutFieldDef[] | null | undefined
): HuduContactFieldMap {
  const sorted = [...(fields ?? [])]
    .filter((field) => field && typeof field === 'object' && String(field.label ?? '').trim())
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  const map: HuduContactFieldMap = {};
  const claimedLabels = new Set<string>();

  const claim = (field: HuduContactField, label: string) => {
    if (map[field] || claimedLabels.has(label)) return;
    map[field] = label;
    claimedLabels.add(label);
  };

  for (const rule of LABEL_RULES) {
    for (const definition of sorted) {
      const label = String(definition.label).trim();
      const lowered = label.toLowerCase();
      if (rule.keywords.some((keyword) => lowered.includes(keyword))) {
        claim(rule.field, label);
        break;
      }
    }
  }

  for (const definition of sorted) {
    const fallback = TYPE_FALLBACKS[String(definition.field_type ?? '').toLowerCase()];
    if (fallback) claim(fallback, String(definition.label).trim());
  }

  return map;
}
