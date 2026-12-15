import { z } from 'zod';

/**
 * The client-safe half of the shared asset-condition module: the condition
 * schema, the shapes a matched device is described in, and the one-line
 * summary of it.
 *
 * Split out of `assetConditions.ts` — which binds the query and therefore
 * imports `@alga-psa/db` — because the same schema validates the asset rule on
 * a recurring ticket definition, and that definition's input schema is parsed
 * in the browser by the schedule editor. A browser bundle cannot carry knex,
 * so the rule builder, the recurring definition input schema and the matching
 * preview import this entry; everything db-coupled stays next door and
 * re-exports these names, so importers of `assetConditions` see no change.
 *
 * Two rules hold in both halves (stated in full in `assetConditions.ts`):
 * unknown never matches, and conditions AND together.
 */

/** `assets.agent_status`, as written by the RMM sync. A closed set: every provider is normalised to it. */
export const ASSET_AGENT_STATUSES = ['online', 'offline', 'overdue', 'unknown'] as const;

/**
 * The `antivirus_status` vocabulary the product itself uses — NinjaOne is
 * normalised to it (getAntivirusInfo) and `assetSummary` reads 'at_risk' to
 * raise a security issue.
 *
 * Deliberately NOT an enum on the condition: it is a suggestion, not a
 * constraint. Level.io copies the provider's own word through
 * (`device.security.antivirus_status` → 'good'), and the column is a plain
 * varchar(50) with no check constraint, so a fleet can legitimately store
 * values outside this list. An enum here would make those devices
 * unselectable while pretending the stored data were normalised.
 */
export const ASSET_ANTIVIRUS_STATUSES = ['protected', 'at_risk', 'unknown'] as const;

const dayWindow = z.number().int().min(1).max(3650);

export const assetConditionsSchema = z.object({
  pending_patches_at_least: z
    .number()
    .int()
    .min(1)
    .max(100_000)
    .optional()
    .describe(
      'Matches when the device reports at least this many pending patches. The count is the OS + software split when either is reported, otherwise the single pending_patches total — the same derivation the asset detail page shows. Devices with no RMM agent never match.'
    ),
  has_failed_patches: z
    .boolean()
    .optional()
    .describe(
      'True matches devices reporting more than zero failed patches; false matches devices reporting exactly zero. Devices that report no failed-patch count at all match neither.'
    ),
  agent_status: z
    .enum(ASSET_AGENT_STATUSES)
    .optional()
    .describe(
      "Matches the agent status recorded by the RMM sync. 'unknown' matches only devices stored with that literal status, never devices with no status at all."
    ),
  not_seen_for_days: dayWindow
    .optional()
    .describe('Matches devices last seen by the RMM longer ago than this many days. Devices never seen do not match.'),
  last_reboot_older_than_days: dayWindow
    .optional()
    .describe('Matches devices whose last reported reboot is older than this many days. Devices with no reported reboot time do not match.'),
  warranty_ends_within_days: z
    .number()
    .int()
    .min(0)
    .max(3650)
    .optional()
    .describe(
      'Matches devices whose warranty_end_date falls on or before this many days from now — already-expired warranties included. Devices with no warranty end date do not match.'
    ),
  disk_utilization_at_least_percent: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe(
      'Matches devices with at least one disk measured at or above this utilisation. Disks reported with capacity only (no used space) are ignored rather than read as 0%.'
    ),
  antivirus_status: z
    .string()
    .min(1)
    .max(50)
    .optional()
    .describe(
      `Matches the antivirus status stored on the device's workstation or server record, ignoring case. AlgaPSA's own vocabulary is ${ASSET_ANTIVIRUS_STATUSES.join(', ')}, but a provider that reports its own word (Level.io sends values such as good) is stored verbatim, so this accepts any stored value. Devices reporting no antivirus status do not match.`
    ),
});

export type AssetConditions = z.infer<typeof assetConditionsSchema>;

/**
 * Which devices the conditions are evaluated over. `rmm_managed` mirrors
 * `applyAssetListFilters`: managed means both rmm_provider and rmm_device_id
 * are present, so a half-written mapping does not count as managed.
 *
 * `include_out_of_service` is the one place this deliberately differs from the
 * MSP asset list, which shows every status. A device keeps its last reported
 * patch counts after it is retired, so a monthly "ticket the devices with
 * pending updates" run would raise work for hardware that left the floor
 * months ago. Retired and inactive devices are therefore excluded unless asked
 * for — but only where the registry says so unambiguously; see
 * ASSET_OUT_OF_SERVICE_STATUS_KINDS for why a custom `undeployable` status
 * does not count.
 */
export const assetConditionScopeSchema = z.object({
  client_id: z.string().uuid().optional().describe('Restrict to one client'),
  asset_type: z.string().min(1).optional().describe('Restrict to one asset type slug, e.g. workstation'),
  asset_types: z.array(z.string().min(1)).optional().describe('Restrict to any of several asset type slugs'),
  rmm_managed: z.boolean().optional().describe('True restricts to RMM-managed devices, false to unmanaged ones'),
  include_out_of_service: z
    .boolean()
    .optional()
    .describe(
      'Include devices that have left service: the builtin Inactive and Retired statuses, and any tenant status of kind archived. Off by default, so automation does not raise work for hardware that is no longer on the floor. Devices with no status, a status the registry does not define, or a custom status of kind undeployable are always included — statuses carried over from before the status registry existed were all recorded as undeployable, so that kind alone does not mean a device has left service.'
    ),
});

export type AssetConditionScope = z.infer<typeof assetConditionScopeSchema>;

export interface AssetConditionSignals {
  pending_patches: number | null;
  failed_patches: number | null;
  agent_status: string | null;
  last_seen_at: string | null;
  last_reboot_at: string | null;
  warranty_end_date: string | null;
  warranty_days_remaining: number | null;
  disk_utilization_percent: number | null;
  antivirus_status: string | null;
}

/** Whole days until the warranty ends; negative once it has lapsed. */
export function warrantyDaysRemainingFrom(warrantyEndDate: string | null, now: Date): number | null {
  if (!warrantyEndDate) return null;
  const end = new Date(warrantyEndDate).getTime();
  return Number.isFinite(end) ? Math.round((end - now.getTime()) / 86_400_000) : null;
}

/** Which signal each condition reads, so a caller can ask whether it may be read at all. */
export const ASSET_CONDITION_SIGNAL_FIELDS: Readonly<Record<keyof AssetConditions, keyof AssetConditionSignals>> = {
  pending_patches_at_least: 'pending_patches',
  has_failed_patches: 'failed_patches',
  agent_status: 'agent_status',
  not_seen_for_days: 'last_seen_at',
  last_reboot_older_than_days: 'last_reboot_at',
  warranty_ends_within_days: 'warranty_end_date',
  disk_utilization_at_least_percent: 'disk_utilization_percent',
  antivirus_status: 'antivirus_status',
};

/** A matched device with its identity, as the caller of a conditions query describes it. */
export interface AssetConditionSignalRecord extends AssetConditionSignals {
  asset_id: string;
  name: string | null;
  asset_tag: string | null;
  client_id: string | null;
  client_name: string | null;
  asset_type: string | null;
}

/**
 * A caller's own `t`, with the summary's key relative to whichever namespace
 * holds it: this module names the phrase ('pendingPatches'), the caller owns
 * where it lives. A summary read on a translated surface — a ticket comment,
 * the rule preview in the schedule editor — passes one; a summary composed
 * where there is no locale to honour (the workflow worker) passes none and
 * gets the English default.
 */
export type AssetSummaryTranslate = (key: string, defaultValue: string, params?: Record<string, unknown>) => string;

/*
 * The phrases below are label-and-value ('pending patches: 12'), and none of their parameters is
 * named `count`: a count parameter puts i18next into plural resolution, which would need a plural
 * form of every phrase in every locale to say nothing more than the number already says.
 */

/** Field, relative translation key and English phrase of each signal a summary can report, in reading order. */
const SIGNAL_PHRASES: ReadonlyArray<{
  field: keyof AssetConditionSignals;
  key: string;
  defaultValue: string;
  value: (record: AssetConditionSignalRecord) => Record<string, unknown> | null;
}> = [
  {
    field: 'pending_patches',
    key: 'pendingPatches',
    defaultValue: 'pending patches: {{value}}',
    value: (record) => (record.pending_patches === null ? null : { value: record.pending_patches }),
  },
  {
    field: 'failed_patches',
    key: 'failedPatches',
    defaultValue: 'failed patches: {{value}}',
    value: (record) => (record.failed_patches === null ? null : { value: record.failed_patches }),
  },
  {
    field: 'agent_status',
    key: 'agentStatus',
    defaultValue: 'agent: {{status}}',
    value: (record) => (record.agent_status ? { status: record.agent_status } : null),
  },
  {
    field: 'last_seen_at',
    key: 'lastSeen',
    defaultValue: 'last seen: {{date}}',
    value: (record) => (record.last_seen_at ? { date: record.last_seen_at.slice(0, 10) } : null),
  },
  {
    field: 'last_reboot_at',
    key: 'lastReboot',
    defaultValue: 'last reboot: {{date}}',
    value: (record) => (record.last_reboot_at ? { date: record.last_reboot_at.slice(0, 10) } : null),
  },
  {
    field: 'warranty_end_date',
    key: 'warrantyEnds',
    defaultValue: 'warranty ends: {{date}}',
    value: (record) => (record.warranty_end_date ? { date: record.warranty_end_date.slice(0, 10) } : null),
  },
  {
    field: 'disk_utilization_percent',
    key: 'diskUse',
    defaultValue: 'disk use: {{percent}}%',
    value: (record) => (record.disk_utilization_percent === null
      ? null
      : { percent: Math.round(record.disk_utilization_percent) }),
  },
  {
    field: 'antivirus_status',
    key: 'antivirusStatus',
    defaultValue: 'antivirus: {{status}}',
    value: (record) => (record.antivirus_status ? { status: record.antivirus_status } : null),
  },
];

/** `{{token}}` interpolation for the English default, so a caller without a `t` still gets the values. */
function interpolate(phrase: string, params: Record<string, unknown>): string {
  return phrase.replace(/\{\{(\w+)\}\}/g, (match, token: string) => (
    token in params ? String(params[token]) : match
  ));
}

/**
 * The signals a condition set selected on, in this module's reading order — so
 * a summary of a matched device reports why it matched rather than everything
 * known about it. `warranty_days_remaining` is the warranty date's derivative
 * and reported as that date, never twice.
 */
export function assetConditionSignalFields(
  conditions: AssetConditions | null | undefined
): Array<keyof AssetConditionSignals> {
  if (!conditions) return [];
  const selected = new Set(
    Object.keys(conditions)
      .filter((condition) => conditions[condition as keyof AssetConditions] !== undefined)
      .map((condition) => ASSET_CONDITION_SIGNAL_FIELDS[condition as keyof AssetConditions])
      .filter((field): field is keyof AssetConditionSignals => Boolean(field))
  );
  return SIGNAL_PHRASES.filter((phrase) => selected.has(phrase.field)).map((phrase) => phrase.field);
}

/**
 * One device on one line: how it is named, then the signals asked for that it
 * actually reports. A signal with no reading is left out rather than written
 * as zero — the same "unknown never matches" the conditions keep.
 *
 * With no `fields`, every signal the device reports is listed; with the fields
 * a rule matched on, the line says why this device is here ("LAPTOP04 —
 * pending patches: 12").
 */
export function formatAssetConditionSummary(
  record: AssetConditionSignalRecord,
  options?: { fields?: ReadonlyArray<keyof AssetConditionSignals>; translate?: AssetSummaryTranslate }
): string {
  const wanted = options?.fields ? new Set(options.fields) : null;
  const translate = options?.translate;
  const parts: string[] = [];
  for (const phrase of SIGNAL_PHRASES) {
    if (wanted && !wanted.has(phrase.field)) continue;
    const params = phrase.value(record);
    if (!params) continue;
    parts.push(translate
      ? translate(phrase.key, phrase.defaultValue, params)
      : interpolate(phrase.defaultValue, params));
  }
  // Either label can be the one a read decision redacted; the asset id is the last resort.
  const head = record.name && record.asset_tag && record.name !== record.asset_tag
    ? `${record.name} (${record.asset_tag})`
    : record.name ?? record.asset_tag ?? record.asset_id;
  return parts.length ? `${head} — ${parts.join(', ')}` : head;
}

