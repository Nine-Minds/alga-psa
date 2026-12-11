/**
 * Hudu People-asset ↔ AlgaPSA contact mapping (Phase 3, EE-only).
 *
 * Sibling of assetMapping.ts on the SHARED CE table
 * `tenant_external_entity_mappings` (`integration_type='hudu'`,
 * `alga_entity_type='contact'`). One-to-one per tenant, both directions;
 * replace is explicit clear+set only.
 *
 * idx_unique_external_mapping IS scoped by alga_entity_type (migration
 * 20260611130000), so a Hudu People-asset id that numerically equals a mapped
 * company or device-asset id cannot collide with the client/asset rows.
 * `external_realm_id = String(hudu company id)` is carried for a different
 * reason: it records which Hudu company a person belongs to, so a client that
 * is later re-mapped to a different Hudu company can be detected (and the row
 * re-aligned) instead of the sync treating the contact as unmapped and
 * creating a duplicate person on every run.
 *
 * The sync fingerprints (last_pull_hash / last_push_hash / *_updated_at) live
 * in the row's metadata jsonb; they are what makes the two-way sync idempotent
 * (echo suppression) and newest-wins decidable.
 *
 * A row's `sync_status` separates a CONFIRMED link from a PENDING one: the
 * unattended sync only ever auto-links on an exact email match, and a
 * fuzzy-name candidate is parked as `suggested` (no field writes in either
 * direction) until a human confirms it. See DECISIONS.md §2a.
 */

import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import { HUDU_INTEGRATION_TYPE, HUDU_MAPPING_TABLE } from './contracts';
import { HUDU_MAPPING_SYNC_STATUS, huduNameSimilarity } from './companyMapping';
import { isConflictPending } from './syncFingerprint';
import type { HuduConflictResolution } from './contactFieldMap';

export const HUDU_CONTACT_MAPPING_ENTITY_TYPE = 'contact' as const;

/**
 * sync_status of a link the sync created from a FUZZY name match. It is inert:
 * neither direction reads or writes fields through it until a human confirms
 * the link (confirmHuduContactMappingRow) or clears it.
 */
export const HUDU_CONTACT_MAPPING_PENDING_STATUS = 'suggested' as const;

/** Name-similarity floor for a fuzzy contact suggestion (people names are short). */
export const HUDU_CONTACT_FUZZY_THRESHOLD = 0.85;
export const HUDU_CONTACT_EMAIL_CONFIDENCE = 1.0;

export interface HuduContactMappingMetadata {
  hudu_name?: string | null;
  hudu_email?: string | null;
  hudu_company_id?: string | number | null;
  asset_layout_id?: number | null;
  url?: string | null;
  stale?: boolean;
  /** The mapped AlgaPSA contact no longer exists: a dangling link, not a failure. */
  alga_missing?: boolean;
  /** Last known archived flag on the Hudu person (drives the archived→live transition). */
  hudu_archived?: boolean;
  /** How the link was established, for the review table. */
  match_source?: HuduContactSuggestionSource | 'manual' | null;
  match_confidence?: number | null;
  /** Hash of the last payload applied FROM Hudu into AlgaPSA. */
  last_pull_hash?: string | null;
  /** Hash of the last payload pushed FROM AlgaPSA into Hudu. */
  last_push_hash?: string | null;
  hudu_updated_at?: string | null;
  alga_updated_at?: string | null;
  /**
   * Set when both sides advanced since the last sync (two-way only). The link
   * is then INERT in both directions until an operator picks a winner — see
   * conflictDetectedPatch / conflictResolutionPatch.
   */
  conflict?: boolean;
  conflict_at?: string | null;
  /** Each side's live `updated_at` when the conflict was detected. */
  conflict_alga_updated_at?: string | null;
  conflict_hudu_updated_at?: string | null;
  conflict_resolved_winner?: HuduConflictResolution | null;
  conflict_resolved_at?: string | null;
}

export interface HuduContactMappingRow {
  id: string;
  tenant: string;
  integration_type: string;
  alga_entity_type: string;
  alga_entity_id: string;
  external_entity_id: string;
  external_realm_id: string | null;
  sync_status: string | null;
  last_synced_at: Date | string | null;
  metadata: HuduContactMappingMetadata | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export type HuduContactMappingErrorCode =
  | 'contact_already_mapped'
  | 'hudu_asset_already_mapped'
  | 'mapping_conflict'
  | 'not_found';

export type HuduContactMappingWriteResult =
  | { ok: true; mapping: HuduContactMappingRow }
  | { ok: false; code: HuduContactMappingErrorCode; message: string };

export interface SetHuduContactMappingInput {
  contactId: string;
  huduAssetId: string | number;
  huduCompanyId: string | number;
  metadata?: HuduContactMappingMetadata;
  /** Park the link as `suggested` (inert) instead of confirming it. */
  pending?: boolean;
}

const scope = {
  integration_type: HUDU_INTEGRATION_TYPE,
  alga_entity_type: HUDU_CONTACT_MAPPING_ENTITY_TYPE,
};

/**
 * Create a mapping row. Rejects (typed) when the AlgaPSA contact OR the Hudu
 * People asset is already mapped for this tenant — replace requires an
 * explicit clear first.
 */
export async function setHuduContactMappingRow(
  knex: Knex,
  tenant: string,
  input: SetHuduContactMappingInput
): Promise<HuduContactMappingWriteResult> {
  const externalId = String(input.huduAssetId);
  const db = tenantDb(knex, tenant);

  const contactTaken = await db.table(HUDU_MAPPING_TABLE)
    .where({ ...scope, alga_entity_id: input.contactId })
    .first('id', 'external_entity_id');
  if (contactTaken) {
    return {
      ok: false,
      code: 'contact_already_mapped',
      message: `Contact is already mapped to Hudu asset ${contactTaken.external_entity_id}. Clear that mapping first.`,
    };
  }

  const huduAssetTaken = await db.table(HUDU_MAPPING_TABLE)
    .where({ ...scope, external_entity_id: externalId })
    .first('id', 'alga_entity_id');
  if (huduAssetTaken) {
    return {
      ok: false,
      code: 'hudu_asset_already_mapped',
      message: `Hudu asset ${externalId} is already mapped to another contact. Clear that mapping first.`,
    };
  }

  try {
    const [row] = await db.table(HUDU_MAPPING_TABLE)
      .insert({
        tenant,
        ...scope,
        alga_entity_id: input.contactId,
        external_entity_id: externalId,
        external_realm_id: String(input.huduCompanyId),
        sync_status: input.pending
          ? HUDU_CONTACT_MAPPING_PENDING_STATUS
          : HUDU_MAPPING_SYNC_STATUS,
        metadata: JSON.stringify({
          hudu_name: input.metadata?.hudu_name ?? null,
          hudu_email: input.metadata?.hudu_email ?? null,
          hudu_company_id: String(input.huduCompanyId),
          asset_layout_id: input.metadata?.asset_layout_id ?? null,
          url: input.metadata?.url ?? null,
          stale: input.metadata?.stale ?? false,
          hudu_archived: input.metadata?.hudu_archived ?? false,
          match_source: input.metadata?.match_source ?? null,
          match_confidence: input.metadata?.match_confidence ?? null,
          last_pull_hash: input.metadata?.last_pull_hash ?? null,
          last_push_hash: input.metadata?.last_push_hash ?? null,
          hudu_updated_at: input.metadata?.hudu_updated_at ?? null,
          alga_updated_at: input.metadata?.alga_updated_at ?? null,
        }),
      })
      .returning('*');
    return { ok: true, mapping: row as HuduContactMappingRow };
  } catch (error) {
    if ((error as { code?: string })?.code === '23505') {
      return {
        ok: false,
        code: 'mapping_conflict',
        message: 'This contact or Hudu asset was just mapped by someone else. Refresh and try again.',
      };
    }
    throw error;
  }
}

export interface ClearHuduContactMappingRef {
  mappingId?: string;
  huduAssetId?: string | number;
  contactId?: string;
}

/** Delete a mapping row by mapping id, Hudu asset id or contact id. Returns rows cleared. */
export async function clearHuduContactMappingRow(
  knex: Knex,
  tenant: string,
  ref: ClearHuduContactMappingRef
): Promise<number> {
  if (!ref.mappingId && ref.huduAssetId === undefined && !ref.contactId) {
    throw new Error('clearHuduContactMappingRow requires mappingId, huduAssetId or contactId');
  }

  const query = tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE).where(scope);
  if (ref.mappingId) {
    query.andWhere({ id: ref.mappingId });
  } else if (ref.huduAssetId !== undefined) {
    query.andWhere({ external_entity_id: String(ref.huduAssetId) });
  } else {
    query.andWhere({ alga_entity_id: ref.contactId });
  }
  return query.del();
}

export interface GetHuduContactMappingRowsFilter {
  /** Restrict to one Hudu company's people (rows carry it as external_realm_id). */
  huduCompanyId?: string | number;
  /**
   * Also return rows for these AlgaPSA contacts whatever their realm. A client
   * re-mapped to a different Hudu company leaves its contact rows stamped with
   * the OLD company id; without this the sync would read them as unmapped and
   * create a duplicate person per contact on every run.
   */
  contactIds?: string[];
  /** Also return rows for these Hudu asset ids whatever their realm (same reason). */
  huduAssetIds?: Array<string | number>;
  /**
   * Cap the rows returned (settings table). Set ⇒ the rows that need a human
   * (parked fuzzy links, pending conflicts) are ordered first, so a tenant with
   * thousands of links still sees the actionable ones on the first page.
   */
  limit?: number;
  /**
   * Read narrowing for the joined `contacts as c` alias (mappingScope.ts).
   * Compiled INTO the query so the settings table's rows and its total come
   * from the same predicate. Omitted by the unattended sync, which is not a
   * caller with a portfolio.
   */
  narrowing?: HuduContactMappingNarrowing;
}

/** The `apply` half of the kernel's client-scope narrowing (alias `c`). */
export interface HuduContactMappingNarrowing {
  apply<T extends Knex.QueryBuilder>(query: T): T;
}

/** The tenant's Hudu contact mappings, with the mapped contact's name/email joined on. */
export async function getHuduContactMappingRows(
  knex: Knex,
  tenant: string,
  filter: GetHuduContactMappingRowsFilter = {}
): Promise<
  Array<HuduContactMappingRow & { contact_name: string | null; contact_email: string | null }>
> {
  const db = tenantDb(knex, tenant);
  const query = db.table(`${HUDU_MAPPING_TABLE} as m`);
  db.tenantJoin(query, 'contacts as c', 'c.tenant', 'm.tenant', {
    type: 'left',
    on(join) {
      join.andOn(knex.raw('c.contact_name_id::text = m.alga_entity_id'));
    },
  });
  query
    .where({
      'm.integration_type': HUDU_INTEGRATION_TYPE,
      'm.alga_entity_type': HUDU_CONTACT_MAPPING_ENTITY_TYPE,
    })
    .select('m.*', 'c.full_name as contact_name', 'c.email as contact_email');

  const contactIds = filter.contactIds ?? [];
  const assetIds = (filter.huduAssetIds ?? []).map(String);
  if (filter.huduCompanyId !== undefined) {
    if (contactIds.length === 0 && assetIds.length === 0) {
      query.andWhere({ 'm.external_realm_id': String(filter.huduCompanyId) });
    } else {
      // Realm OR either side's own id, so a realm-drifted row is still found.
      query.andWhere((builder) => {
        builder.where('m.external_realm_id', String(filter.huduCompanyId));
        if (contactIds.length > 0) builder.orWhereIn('m.alga_entity_id', contactIds);
        if (assetIds.length > 0) builder.orWhereIn('m.external_entity_id', assetIds);
      });
    }
  }
  if (filter.narrowing) {
    filter.narrowing.apply(query);
  }
  if (filter.limit !== undefined) {
    query
      .orderByRaw(
        `case when m.sync_status = ? or coalesce(m.metadata->>'conflict', 'false') = 'true' then 0 else 1 end, m.last_synced_at desc nulls last`,
        [HUDU_CONTACT_MAPPING_PENDING_STATUS]
      )
      .limit(filter.limit);
  }
  return query;
}

/**
 * How many contact mappings the caller may see (the table shows a capped page).
 * A narrowing joins the contact in, so the total counts the same rows the list
 * returns — a row whose contact is outside the caller's portfolio (or gone)
 * counts for neither.
 */
export async function countHuduContactMappingRows(
  knex: Knex,
  tenant: string,
  options: { narrowing?: HuduContactMappingNarrowing } = {}
): Promise<number> {
  if (!options.narrowing) {
    const row = await tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
      .where(scope)
      .count<{ count: string }>({ count: '*' })
      .first();
    return Number(row?.count ?? 0);
  }

  const db = tenantDb(knex, tenant);
  const query = db.table(`${HUDU_MAPPING_TABLE} as m`);
  db.tenantJoin(query, 'contacts as c', 'c.tenant', 'm.tenant', {
    type: 'left',
    on(join) {
      join.andOn(knex.raw('c.contact_name_id::text = m.alga_entity_id'));
    },
  });
  query.where({
    'm.integration_type': HUDU_INTEGRATION_TYPE,
    'm.alga_entity_type': HUDU_CONTACT_MAPPING_ENTITY_TYPE,
  });
  options.narrowing.apply(query);
  const row = await query.count<{ count: string }>({ count: '*' }).first();
  return Number(row?.count ?? 0);
}

/** One mapping row by id (no joins) — the conflict-resolution path reads its metadata. */
export async function getHuduContactMappingById(
  knex: Knex,
  tenant: string,
  mappingId: string
): Promise<HuduContactMappingRow | null> {
  const row = await tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, id: mappingId })
    .first('*');
  return (row as HuduContactMappingRow) ?? null;
}

/**
 * Whether a row is parked on a two-way conflict: both sides changed the same
 * person since the last sync, so NEITHER change is applied until an operator
 * picks a winner (resolveHuduContactConflict).
 */
export function isConflictedHuduContactMapping(
  row: Pick<HuduContactMappingRow, 'metadata'> | null | undefined
): boolean {
  return isConflictPending(row?.metadata);
}

/** Whether a row is a parked fuzzy suggestion (inert until confirmed). */
export function isPendingHuduContactMapping(
  row: Pick<HuduContactMappingRow, 'sync_status'> | null | undefined
): boolean {
  return row?.sync_status === HUDU_CONTACT_MAPPING_PENDING_STATUS;
}

/**
 * Promote a parked fuzzy suggestion to a confirmed link. Returns rows updated
 * (0 when the row is gone or already confirmed).
 */
export async function confirmHuduContactMappingRow(
  knex: Knex,
  tenant: string,
  mappingId: string
): Promise<number> {
  return tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, id: mappingId, sync_status: HUDU_CONTACT_MAPPING_PENDING_STATUS })
    .update({ sync_status: HUDU_MAPPING_SYNC_STATUS });
}

/**
 * Re-stamp a row's realm after the client was re-mapped to a different Hudu
 * company. The link itself (contact ↔ person) is unchanged; only the recorded
 * company moves, so the next run finds the row in its own realm again.
 */
export async function realignHuduContactMappingRealm(
  knex: Knex,
  tenant: string,
  mappingId: string,
  huduCompanyId: string | number
): Promise<number> {
  return tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, id: mappingId })
    .update({
      external_realm_id: String(huduCompanyId),
      metadata: knex.raw(`coalesce(metadata, '{}'::jsonb) || ?::jsonb`, JSON.stringify({
        hudu_company_id: String(huduCompanyId),
      })),
    });
}

/**
 * Merge a metadata patch into a mapping row (sibling keys preserved) and
 * optionally stamp last_synced_at. Returns rows updated.
 */
export async function updateHuduContactMappingMetadata(
  knex: Knex,
  tenant: string,
  mappingId: string,
  patch: HuduContactMappingMetadata,
  syncedAt?: Date | string
): Promise<number> {
  const update: Record<string, unknown> = {
    metadata: knex.raw(`coalesce(metadata, '{}'::jsonb) || ?::jsonb`, JSON.stringify(patch)),
  };
  if (syncedAt !== undefined) {
    update.last_synced_at = syncedAt;
  }
  return tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, id: mappingId })
    .update(update);
}

// ============ Resolvers ============

export async function resolveContactIdForHuduAsset(
  knex: Knex,
  tenant: string,
  huduAssetId: string | number
): Promise<string | null> {
  const row = await tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, external_entity_id: String(huduAssetId) })
    .first('alga_entity_id');
  return row?.alga_entity_id ?? null;
}

export async function resolveHuduAssetIdForContact(
  knex: Knex,
  tenant: string,
  contactId: string
): Promise<string | null> {
  const row = await tenantDb(knex, tenant).table(HUDU_MAPPING_TABLE)
    .where({ ...scope, alga_entity_id: contactId })
    .first('external_entity_id');
  return row?.external_entity_id ?? null;
}

// ============ Suggestion matcher (pure) ============

export type HuduContactSuggestionSource = 'mapping' | 'email' | 'fuzzy_name';

export interface HuduContactMappingSuggestion {
  contact_id: string;
  contact_name: string;
  source: HuduContactSuggestionSource;
  confidence: number;
}

export interface HuduMatcherPerson {
  id: number;
  name: string;
  email?: string | null;
}

export interface AlgaMatcherContact {
  contact_name_id: string;
  full_name: string;
  email?: string | null;
}

export interface HuduContactExistingMappingRef {
  contact_id: string;
  hudu_asset_id: string | number;
}

function normalizeEmail(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

/**
 * Suggest a contact for each unmapped Hudu People asset. Priority per person:
 * (1) an existing mapping row → 'mapping', 1.0 (so callers can show the link
 * without a second query); (2) exact case-insensitive email → 'email', 1.0;
 * (3) fuzzy full-name ≥ HUDU_CONTACT_FUZZY_THRESHOLD → 'fuzzy_name', score.
 * Each contact is claimed by at most one suggestion.
 */
export function suggestHuduContactMappings(
  people: HuduMatcherPerson[],
  contacts: AlgaMatcherContact[],
  existingMappings: HuduContactExistingMappingRef[] = []
): Map<number, HuduContactMappingSuggestion> {
  const suggestions = new Map<number, HuduContactMappingSuggestion>();
  const contactById = new Map(contacts.map((contact) => [contact.contact_name_id, contact]));

  const mappedAssetIds = new Set(existingMappings.map((m) => String(m.hudu_asset_id)));
  const claimedContactIds = new Set(existingMappings.map((m) => m.contact_id));

  for (const mapping of existingMappings) {
    const person = people.find((p) => String(p.id) === String(mapping.hudu_asset_id));
    if (!person) continue;
    suggestions.set(person.id, {
      contact_id: mapping.contact_id,
      contact_name: contactById.get(mapping.contact_id)?.full_name ?? person.name,
      source: 'mapping',
      confidence: 1,
    });
  }

  const candidates = people.filter((person) => !mappedAssetIds.has(String(person.id)));
  const available = () => contacts.filter((c) => !claimedContactIds.has(c.contact_name_id));

  const claim = (
    personId: number,
    contact: AlgaMatcherContact,
    source: HuduContactSuggestionSource,
    confidence: number
  ) => {
    suggestions.set(personId, {
      contact_id: contact.contact_name_id,
      contact_name: contact.full_name,
      source,
      confidence: Number(confidence.toFixed(4)),
    });
    claimedContactIds.add(contact.contact_name_id);
  };

  // Pass 1: exact email.
  for (const person of candidates) {
    if (suggestions.has(person.id)) continue;
    const email = normalizeEmail(person.email);
    if (!email) continue;
    const match = available().find((c) => normalizeEmail(c.email) === email);
    if (match) claim(person.id, match, 'email', HUDU_CONTACT_EMAIL_CONFIDENCE);
  }

  // Pass 2: fuzzy full name, best pairs first (greedy one-to-one).
  const pairs: Array<{ person: HuduMatcherPerson; contact: AlgaMatcherContact; score: number }> = [];
  for (const person of candidates) {
    if (suggestions.has(person.id)) continue;
    for (const contact of available()) {
      const score = huduNameSimilarity(person.name, contact.full_name);
      if (score >= HUDU_CONTACT_FUZZY_THRESHOLD) pairs.push({ person, contact, score });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  for (const pair of pairs) {
    if (suggestions.has(pair.person.id) || claimedContactIds.has(pair.contact.contact_name_id)) continue;
    claim(pair.person.id, pair.contact, 'fuzzy_name', pair.score);
  }

  return suggestions;
}
