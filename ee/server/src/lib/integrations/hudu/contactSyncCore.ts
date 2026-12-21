/**
 * Hudu contact (People asset) two-way sync core (Phase 3, EE-only, session-free).
 *
 * One client per invocation; the tenant engine (runHuduTenantSync) and the
 * manual per-client action share it. Session-free like the asset cores, so the
 * daily auto-sync can call it from a background job: contact writes go through
 * ContactModel inside a caller-owned transaction with the Entra sync's event
 * parity (queueContactCreated / trackContactUpdates), attributed to the
 * supplied actor.
 *
 * Direction rules (see ee/plans/2026-12-04-hudu-contact-kb-sync/DECISIONS.md):
 * - pull: Hudu People assets → contacts (create or link, then field refresh).
 * - push: client contacts → Hudu People assets (create or update).
 * - two_way: both, decided per record by resolveSyncWinner (newest wins; both
 *   changed ⇒ NOTHING is written and the link is parked as a pending conflict
 *   for an operator to resolve).
 *
 * Invariants that keep a two-way sync honest:
 * - ENTRA-WON: a contact with an active entra_contact_links row never takes
 *   field writes from Hudu (counted as entraSkipped). Entra owns those fields.
 * - ECHO SUPPRESSION: every write stamps BOTH fingerprints — the shape the pull
 *   compares (the Hudu projection) and the shape the push compares (the Hudu
 *   write payload) — so the record we just wrote cannot read back as a remote
 *   change on the next run. A direction only ever compares its own shape; the
 *   two hashes are never compared against each other (they never match).
 * - NO DELETES, NO RESURRECTIONS: a missing or archived Hudu person flags the
 *   mapping `stale`; a contact a tenant deactivated is only reactivated on a
 *   real archived→live transition in Hudu, under the `mirror` policy.
 * - NO WRITES TO AN ARCHIVED PERSON: Hudu lists its soft-deleted people, so
 *   BOTH directions test `archived` per record. The push neither adopts one as
 *   a contact's Hudu record nor updates one, and never clears the `stale` flag
 *   the pull sets for it.
 * - NO AUTOMATIC CONFLICT WINNER: when both sides changed the same person since
 *   the last sync, neither change is applied. The link is flagged `conflict`
 *   (counted, badged, inert in BOTH directions) and waits for an operator to
 *   pick the side to keep. An auto-pick policy destroyed the other side's edit
 *   on a schedule nobody was watching.
 * - NO SILENT FUZZY LINKS: the unattended sync auto-links on an exact email
 *   match only. A fuzzy-name candidate is parked as a `suggested` mapping row
 *   (inert in both directions, counted as needsReview) for a human to confirm,
 *   because writing Hudu's fields onto a same-ish name is unrecoverable.
 * - LINK BEFORE CREATE, BOTH WAYS: the suggestion matcher runs for the whole
 *   run, not just the pull. A push that consulted no matcher created a second
 *   Hudu person for every contact already in the designated layout — one
 *   duplicate per contact on the first run, and there is no delete path to take
 *   them back.
 */

import logger from '@alga-psa/core/logger';
import { createTenantKnex } from 'server/src/lib/db';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { queueContactCreated, trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import { normalizePhoneForSearch } from '@alga-psa/shared/models/contactPhoneValue';
import type { ContactPhoneNumberInput } from '@alga-psa/types';
import { createHuduClient, HuduRequestError } from './huduClient';
import type { HuduClient, HuduErrorKind } from './huduClient';
import { getHuduIntegration } from './huduIntegrationRepository';
import { resolveHuduCompanyIdForClient } from './companyMapping';
import { contactDesignatedLayoutIds, parseAssetLayoutTypeMap } from './assetLayoutMapShared';
import { deriveAssetFieldKey } from './layoutFieldSchema';
import { buildHuduRecordUrl } from './referenceData';
import {
  directionPulls,
  directionPushes,
  effectiveHuduContactLayoutIds,
  parseHuduContactSync,
  type HuduContactFieldMap,
  type HuduContactSyncSettings,
} from './contactFieldMap';
import {
  getHuduContactMappingRows,
  isConflictedHuduContactMapping,
  isPendingHuduContactMapping,
  realignHuduContactMappingRealm,
  setHuduContactMappingRow,
  suggestHuduContactMappings,
  updateHuduContactMappingMetadata,
  type AlgaMatcherContact,
  type HuduContactMappingMetadata,
  type HuduContactMappingRow,
  type HuduContactSuggestionSource,
} from './contactMapping';
import {
  conflictClearedPatch,
  conflictDetectedPatch,
  huduPayloadHash,
  recordedSyncTimestamps,
  resolveSyncWinner,
} from './syncFingerprint';
import type { HuduAsset } from './contracts';

export interface HuduContactSyncCounts {
  /** Contacts created in AlgaPSA from Hudu People assets. */
  created: number;
  /** Contacts updated in AlgaPSA from Hudu. */
  updated: number;
  /** Hudu People assets created from AlgaPSA contacts. */
  pushedCreated: number;
  /** Hudu People assets updated from AlgaPSA contacts. */
  pushedUpdated: number;
  /** Nothing to do (echo-suppressed, identical, or no winner). */
  skipped: number;
  /** Field writes suppressed because Entra owns the contact. */
  entraSkipped: number;
  /** Mappings flagged stale (Hudu person missing or archived). */
  stale: number;
  /**
   * Links parked on a conflict: both sides changed since the last sync, so
   * nothing was written and an operator has to pick the side to keep.
   */
  conflicts: number;
  /** Fuzzy-name candidates parked for a human to confirm (never written to). */
  needsReview: number;
  /** Per-record failures that did not abort the client. */
  failed: number;
}

/**
 * How many per-record explanations one client's run reports. The run summary is
 * stored as jsonb and read by a settings card, so the list is capped and the
 * overflow is counted in a closing line.
 */
export const HUDU_CONTACT_ISSUE_LIMIT = 10;

export type HuduContactSyncResult =
  | ({ state: 'ok'; syncedAt: string; issues: string[] } & HuduContactSyncCounts)
  | { state: 'unmapped' }
  | { state: 'disabled' }
  | { state: 'no_layouts' }
  | { state: 'error'; error: string; errorKind?: HuduErrorKind };

export function emptyContactSyncCounts(): HuduContactSyncCounts {
  return {
    created: 0,
    updated: 0,
    pushedCreated: 0,
    pushedUpdated: 0,
    skipped: 0,
    entraSkipped: 0,
    stale: 0,
    conflicts: 0,
    needsReview: 0,
    failed: 0,
  };
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorResult(error: unknown): Extract<HuduContactSyncResult, { state: 'error' }> {
  return {
    state: 'error',
    error: toErrorMessage(error),
    ...(error instanceof HuduRequestError ? { errorKind: error.hudu.kind } : {}),
  };
}

// ============ Field projection ============

/** Values of a Hudu asset's fields keyed by normalized label (first wins). */
function huduFieldValues(asset: HuduAsset): Map<string, unknown> {
  const byKey = new Map<string, unknown>();
  for (const field of [...(asset.fields ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))) {
    const key = deriveAssetFieldKey(field?.label);
    if (key && !byKey.has(key)) byKey.set(key, field.value);
  }
  return byKey;
}

function asPlainText(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : String(value);
  // Hudu RichText fields arrive as HTML; contact `notes` is plain text.
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

export interface HuduContactProjection {
  full_name: string;
  email: string | null;
  phone: string | null;
  role: string | null;
  notes: string | null;
}

/** Project a Hudu People asset onto the AlgaPSA contact fields via the field map. */
export function projectHuduPerson(
  asset: HuduAsset,
  fieldMap: HuduContactFieldMap
): HuduContactProjection {
  const values = huduFieldValues(asset);
  const read = (label: string | undefined): string | null => {
    if (!label) return null;
    const value = values.get(deriveAssetFieldKey(label));
    const text = asPlainText(value);
    return text ? text : null;
  };
  return {
    full_name: String(asset.name ?? '').trim(),
    email: read(fieldMap.email) ?? (asPlainText(asset.primary_mail) || null),
    phone: read(fieldMap.phone),
    role: read(fieldMap.role),
    notes: read(fieldMap.notes),
  };
}

/** An existing contact_phone_numbers row, in the shape ContactModel takes back. */
export interface AlgaContactPhoneRow {
  contact_phone_number_id: string;
  phone_number: string;
  extension: string | null;
  canonical_type: string | null;
  custom_type: string | null;
  is_default: boolean;
  display_order: number;
}

interface AlgaContactRow {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  role: string | null;
  notes: string | null;
  is_inactive: boolean | null;
  updated_at: Date | string | null;
  /** 'person' | 'shared_mailbox' — a shared mailbox is not a Hudu person. */
  contact_kind?: string | null;
  default_phone_number?: string | null;
  phone_rows?: AlgaContactPhoneRow[];
}

/**
 * A shared mailbox (support@, billing@) is a routing address the app itself
 * treats as not-a-person — ClientContactsList, the portal tab and the bulk
 * invitation dialog all exclude the kind. The mirror has to agree: pushing one
 * would plant a "Support Mailbox" person in the customer's Hudu People layout.
 */
function isSharedMailboxContact(contact: AlgaContactRow): boolean {
  return contact.contact_kind === 'shared_mailbox';
}

/**
 * The AlgaPSA-side payload a push sends (also the push fingerprint input).
 *
 * `allowedLabels` is the set of labels the target Hudu layout actually defines
 * (normalized Hudu-style). Hudu RAISES on an unknown custom-field label rather
 * than ignoring it, which would fail every push for the client; a label the
 * layout no longer has is therefore dropped here and reported by the caller.
 */
export function buildContactPushPayload(
  contact: AlgaContactRow,
  fieldMap: HuduContactFieldMap,
  allowedLabels?: ReadonlySet<string>
): { name: string; custom_fields: Record<string, unknown>; droppedLabels: string[] } {
  const custom: Record<string, unknown> = {};
  const droppedLabels: string[] = [];
  const put = (label: string | undefined, value: string | null | undefined) => {
    if (!label) return;
    if (value === null || value === undefined || value === '') return;
    if (allowedLabels && !allowedLabels.has(deriveAssetFieldKey(label))) {
      droppedLabels.push(label);
      return;
    }
    custom[label] = value;
  };
  put(fieldMap.email, contact.email);
  put(fieldMap.phone, contact.default_phone_number ?? null);
  put(fieldMap.role, contact.role);
  put(fieldMap.notes, contact.notes);
  return { name: contact.full_name, custom_fields: custom, droppedLabels };
}

function phoneRows(phone: string | null): ContactPhoneNumberInput[] | undefined {
  if (!phone) return undefined;
  return [{ phone_number: phone, canonical_type: 'mobile', is_default: true }];
}

/** A stored row back in ContactModel's input shape (its own id preserved). */
function toPhoneInput(row: AlgaContactPhoneRow, isDefault: boolean, order: number): ContactPhoneNumberInput {
  return {
    contact_phone_number_id: row.contact_phone_number_id,
    phone_number: row.phone_number,
    ...(row.extension ? { extension: row.extension } : {}),
    // Exactly one of the two, which is what validatePhoneNumbers enforces.
    ...(row.custom_type
      ? { custom_type: row.custom_type }
      : { canonical_type: (row.canonical_type ?? 'mobile') as ContactPhoneNumberInput['canonical_type'] }),
    is_default: isDefault,
    display_order: order,
  } as ContactPhoneNumberInput;
}

/**
 * Merge Hudu's single phone value into the contact's existing rows.
 *
 * ContactModel.replacePhoneNumbers REPLACES the whole set, so handing it one
 * row would delete every other number the contact has (an office DID, a
 * direct line) with no record and no undo. Instead:
 * - the number already on the contact ⇒ `undefined` (no write at all);
 * - a new number ⇒ it is ADDED as the default and every existing row is kept,
 *   demoted to non-default.
 */
export function mergeHuduPhoneNumbers(
  existing: AlgaContactPhoneRow[] | undefined,
  huduPhone: string | null
): ContactPhoneNumberInput[] | undefined {
  if (!huduPhone) return undefined;
  const rows = [...(existing ?? [])].sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0));
  if (rows.length === 0) return phoneRows(huduPhone);

  const target = normalizePhoneForSearch(huduPhone);
  // Already on the contact (under any type, in any slot) ⇒ no write at all.
  if (rows.some((row) => normalizePhoneForSearch(row.phone_number) === target)) return undefined;

  return [
    { phone_number: huduPhone, canonical_type: 'mobile', is_default: true, display_order: 0 },
    ...rows.map((row, index) => toPhoneInput(row, false, index + 1)),
  ];
}

// ============ Entra ownership ============

/** Contact ids with an ACTIVE Entra link — Hudu must never write their fields. */
async function entraOwnedContactIds(
  knex: Knex,
  tenant: string,
  contactIds: string[]
): Promise<Set<string>> {
  if (contactIds.length === 0) return new Set();
  const rows = await tenantDb(knex, tenant).table('entra_contact_links')
    .whereIn('contact_name_id', contactIds)
    .andWhere({ link_status: 'active' })
    .select('contact_name_id');
  return new Set(rows.map((row: { contact_name_id: string }) => String(row.contact_name_id)));
}

// ============ Config resolution ============

export interface HuduContactSyncConfig {
  settings: HuduContactSyncSettings;
  layoutIds: number[];
  baseUrl: string | null;
}

/**
 * Settings + the effective layout list: explicit `layout_ids` win so an admin
 * can narrow the sync, otherwise every layout designated `contacts` in the
 * asset-layout map is used.
 */
export async function resolveContactSyncConfig(
  knex: Knex,
  tenant: string
): Promise<HuduContactSyncConfig> {
  const row = await getHuduIntegration(knex, tenant);
  const settings = parseHuduContactSync(row?.settings);
  const designated = contactDesignatedLayoutIds(parseAssetLayoutTypeMap(row?.settings));
  return {
    settings,
    layoutIds: effectiveHuduContactLayoutIds(settings, designated),
    baseUrl: row?.base_url ?? null,
  };
}

// ============ Core ============

/**
 * Sync one mapped client's contacts against its Hudu company's People assets.
 * Per-record failures are isolated and counted; a Hudu transport failure
 * surfaces as a typed error with no partial writes beyond what already
 * committed (each record commits on its own).
 */
export async function syncHuduClientContactsCore(
  tenant: string,
  actorUserId: string,
  clientId: string,
  options: { config?: HuduContactSyncConfig } = {}
): Promise<HuduContactSyncResult> {
  try {
    const { knex } = await createTenantKnex(tenant);
    const config = options.config ?? (await resolveContactSyncConfig(knex, tenant));
    if (!config.settings.enabled) return { state: 'disabled' };
    if (config.layoutIds.length === 0) return { state: 'no_layouts' };

    const huduCompanyId = await resolveHuduCompanyIdForClient(knex, tenant, clientId);
    if (!huduCompanyId) return { state: 'unmapped' };

    const { direction, field_map: fieldMap, deactivation } = config.settings;
    const counts = emptyContactSyncCounts();
    const syncedAt = new Date().toISOString();
    /**
     * What went wrong, per record, in words an admin can act on. `failed` on
     * its own told nobody WHICH person could not sync or why — the only account
     * of a cross-client email clash was a server log line.
     */
    const issues: string[] = [];
    let issuesOmitted = 0;
    const noteIssue = (message: string): void => {
      if (issues.length >= HUDU_CONTACT_ISSUE_LIMIT) {
        issuesOmitted += 1;
        return;
      }
      issues.push(message);
    };
    // Parked fuzzy links are counted once per record, not once per direction.
    const reviewed = new Set<string>();
    const countReview = (mappingId: string): void => {
      if (reviewed.has(mappingId)) return;
      reviewed.add(mappingId);
      counts.needsReview += 1;
    };
    // Same for a parked conflict: the pull flags it, the push then finds it
    // already flagged, and one record must not count as two conflicts.
    const conflicted = new Set<string>();
    const countConflict = (mappingId: string): void => {
      if (conflicted.has(mappingId)) return;
      conflicted.add(mappingId);
      counts.conflicts += 1;
    };

    // Hudu side: one request per designated layout, sequential (300 req/min).
    const client = await createHuduClient(tenant);
    const people: HuduAsset[] = [];
    for (const layoutId of config.layoutIds) {
      const page = await client.getAssets(Number(huduCompanyId), { asset_layout_id: layoutId });
      people.push(...page);
    }
    const personById = new Map(people.map((person) => [String(person.id), person]));

    // AlgaPSA side.
    const contacts: AlgaAlgaContactRows = await listClientContacts(knex, tenant, clientId);
    // Realm-scoped rows PLUS this client's own contacts and this company's own
    // people whatever their realm, so a client re-mapped to a different Hudu
    // company re-uses (and re-aligns) its links instead of duplicating people.
    const mappingRows = await getHuduContactMappingRows(knex, tenant, {
      huduCompanyId,
      contactIds: contacts.map((contact) => contact.contact_name_id),
      huduAssetIds: people.map((person) => person.id),
    });
    const contactById = new Map(contacts.map((contact) => [contact.contact_name_id, contact]));
    const entraOwned = await entraOwnedContactIds(
      knex,
      tenant,
      contacts.map((contact) => contact.contact_name_id)
    );
    // Typed to the base row so a freshly written mapping (no joined contact
    // columns) can be cached alongside the joined ones.
    const mappingByPersonId = new Map<string, HuduContactMappingRow>(
      mappingRows.map((row) => [row.external_entity_id, row])
    );
    const mappingByContactId = new Map<string, HuduContactMappingRow>(
      mappingRows.map((row) => [row.alga_entity_id, row])
    );

    /**
     * Persist a metadata patch AND keep the in-run caches coherent.
     *
     * The push phase reads the very rows the pull just stamped. Handing it the
     * pre-pull copy made its echo check compare against a superseded
     * fingerprint, so a two_way run re-pushed to Hudu exactly what it had just
     * pulled from it.
     */
    const stamp = async (
      mapping: HuduContactMappingRow | null,
      patch: HuduContactMappingMetadata
    ): Promise<HuduContactMappingRow | null> => {
      if (!mapping) return null;
      await updateHuduContactMappingMetadata(knex, tenant, mapping.id, patch, syncedAt);
      const merged: HuduContactMappingRow = {
        ...mapping,
        last_synced_at: syncedAt,
        metadata: { ...(mapping.metadata ?? {}), ...patch },
      };
      mappingByPersonId.set(merged.external_entity_id, merged);
      mappingByContactId.set(merged.alga_entity_id, merged);
      return merged;
    };

    /**
     * An archived Hudu person is SOFT-DELETED, and Hudu lists it anyway:
     * GET /companies/{id}/assets narrows on `archived` only when the parameter
     * is given, and this run needs the archived people (the pull mirrors them
     * onto the contact), so every record is tested here instead.
     *
     * The link is flagged, in BOTH directions, and nothing is written to the
     * record: a push that updated it filed this contact's details into a
     * record nobody in Hudu can see, and cleared the very `stale` flag the
     * pull had just set for the same person.
     *
     * Flagged once: a tenant whose People layout holds archived ex-staff must
     * not re-count the same dead link on every run.
     */
    const flagArchivedPerson = async (mapping: HuduContactMappingRow): Promise<void> => {
      const metadata = mapping.metadata ?? {};
      if (metadata.stale === true && metadata.hudu_archived === true) {
        counts.skipped += 1;
        return;
      }
      counts.stale += 1;
      await stamp(mapping, { stale: true, hudu_archived: true });
    };

    /**
     * One matcher for the whole run. BOTH directions read it: the pull to link
     * (or park) a person it would otherwise create a contact for, the push to
     * link a contact to the person already in the layout instead of creating a
     * duplicate of it.
     */
    const suggestions = suggestHuduContactMappings(
      people.map((person) => ({
        id: person.id,
        name: person.name,
        email: projectHuduPerson(person, fieldMap).email,
      })),
      contacts.map(
        (contact): AlgaMatcherContact => ({
          contact_name_id: contact.contact_name_id,
          full_name: contact.full_name,
          email: contact.email,
        })
      ),
      mappingRows.map((row) => ({ contact_id: row.alga_entity_id, hudu_asset_id: row.external_entity_id }))
    );
    // The same suggestions keyed from the contact's side, for the push. Source
    // 'mapping' is dropped: those contacts already hold a real link.
    const suggestionByContactId = new Map<
      string,
      { personId: number; source: HuduContactSuggestionSource; confidence: number }
    >();
    for (const [personId, suggestion] of suggestions) {
      if (suggestion.source === 'mapping') continue;
      suggestionByContactId.set(suggestion.contact_id, {
        personId,
        source: suggestion.source,
        confidence: suggestion.confidence,
      });
    }

    /**
     * Park a candidate link for a human: the row is written `pending`, which
     * both directions treat as inert until an admin confirms it. Two things
     * take this path — a fuzzy NAME match, and an address that belongs to a
     * shared mailbox.
     */
    const parkCandidate = async (
      person: HuduAsset,
      projection: HuduContactProjection,
      suggestion: { contact_id: string; source: HuduContactSuggestionSource; confidence: number }
    ): Promise<void> => {
      const parked = await setHuduContactMappingRow(knex, tenant, {
        contactId: suggestion.contact_id,
        huduAssetId: person.id,
        huduCompanyId,
        pending: true,
        metadata: {
          hudu_name: person.name,
          hudu_email: projection.email,
          asset_layout_id: person.asset_layout_id ?? null,
          url: buildHuduRecordUrl(person, config.baseUrl),
          hudu_updated_at: isoOrNull(person.updated_at),
          match_source: suggestion.source,
          match_confidence: suggestion.confidence,
        },
      });
      if (parked.ok) {
        mappingByPersonId.set(String(person.id), parked.mapping);
        mappingByContactId.set(suggestion.contact_id, parked.mapping);
        countReview(parked.mapping.id);
      } else {
        countReview(`person-${person.id}`);
      }
    };

    // ---- Pull: Hudu person → contact (create/link, then fields) ----
    if (directionPulls(direction)) {
      for (const person of people) {
        try {
          const mapping = await alignRealm(
            knex,
            tenant,
            mappingByPersonId.get(String(person.id)) ?? null,
            huduCompanyId
          );
          if (person.archived === true) {
            if (mapping) {
              await flagArchivedPerson(mapping);
              // A parked fuzzy link and a parked conflict are both inert: a
              // link waiting on a human must not take a write from Hudu.
              if (
                deactivation === 'mirror' &&
                !isPendingHuduContactMapping(mapping) &&
                !isConflictedHuduContactMapping(mapping)
              ) {
                const contact = contactById.get(mapping.alga_entity_id);
                if (contact && contact.is_inactive !== true && !entraOwned.has(contact.contact_name_id)) {
                  await applyContactPatch(knex, tenant, actorUserId, contact, { is_inactive: true });
                  counts.updated += 1;
                }
              }
            }
            continue;
          }

          const projection = projectHuduPerson(person, fieldMap);
          if (!projection.full_name) {
            counts.skipped += 1;
            continue;
          }

          // Resolve (or create) the AlgaPSA contact this person maps to.
          let contactId = mapping?.alga_entity_id ?? null;
          let mappingRow: HuduContactMappingRow | null = mapping;
          let justCreated = false;
          if (!contactId) {
            const suggestion = suggestions.get(person.id);
            // NO SILENT FUZZY LINKS: park the candidate and move on. Creating a
            // second contact for a near-identical name is just as wrong as
            // overwriting the wrong one, so neither happens here.
            if (suggestion?.source === 'fuzzy_name') {
              await parkCandidate(person, projection, suggestion);
              continue;
            }
            /**
             * A SHARED MAILBOX IS NOT A PERSON, in either direction. The push
             * refuses to create one in Hudu (isSharedMailboxContact); adopting
             * one here would be the same mistake backwards — an exact match on
             * support@ would write the Hudu person's name, role and phone over
             * the mailbox row the app itself treats as not-a-person. Park it
             * for a human instead, and never create a second contact for an
             * address a mailbox already holds (tenant-wide email uniqueness
             * would refuse it anyway).
             */
            const matchedContact = suggestion ? contactById.get(suggestion.contact_id) : undefined;
            if (suggestion && matchedContact && isSharedMailboxContact(matchedContact)) {
              await parkCandidate(person, projection, suggestion);
              noteIssue(
                `Hudu person "${person.name}" shares an address with the shared mailbox "${matchedContact.full_name}". The link is waiting for your review; a mailbox is never synced as a person on its own.`
              );
              continue;
            }
            if (suggestion) {
              // 'email' (exact, 1.0) or an existing link found in another realm.
              contactId = suggestion.contact_id;
            } else {
              contactId = await createContactFromHuduPerson(
                knex,
                tenant,
                actorUserId,
                clientId,
                projection
              );
              counts.created += 1;
              justCreated = true;
            }
            if (!contactId) {
              counts.skipped += 1;
              continue;
            }
            const write = await setHuduContactMappingRow(knex, tenant, {
              contactId,
              huduAssetId: person.id,
              huduCompanyId,
              metadata: {
                hudu_name: person.name,
                hudu_email: projection.email,
                asset_layout_id: person.asset_layout_id ?? null,
                url: buildHuduRecordUrl(person, config.baseUrl),
                hudu_updated_at: isoOrNull(person.updated_at),
                match_source: justCreated ? null : 'email',
                match_confidence: justCreated ? null : 1,
              },
            });
            if (!write.ok) {
              counts.failed += 1;
              continue;
            }
            mappingRow = write.mapping;
            mappingByPersonId.set(String(person.id), write.mapping);
            mappingByContactId.set(contactId, write.mapping);
          }

          // A parked fuzzy link is inert until a human confirms it.
          if (isPendingHuduContactMapping(mappingRow)) {
            countReview(mappingRow!.id);
            continue;
          }
          // A parked CONFLICT is inert too: both sides changed this person, so
          // neither change is applied until an operator picks the side to keep
          // (resolveHuduContactConflict). Re-counted every run so the summary
          // keeps reporting the backlog.
          if (isConflictedHuduContactMapping(mappingRow)) {
            countConflict(mappingRow!.id);
            continue;
          }

          const contact = contactById.get(contactId) ?? (await readContact(knex, tenant, contactId));
          if (!contact) {
            // The mapped AlgaPSA contact is gone (deleted by hand). The link is
            // dangling, not broken: flag it once and move on. Counting it
            // `failed` reported a permanent failure on every later run, and
            // re-creating the contact would resurrect a deleted record.
            if (mappingRow?.metadata?.alga_missing === true) {
              counts.skipped += 1;
            } else {
              counts.stale += 1;
              await stamp(mappingRow, { stale: true, alga_missing: true });
            }
            continue;
          }
          contactById.set(contactId, contact);

          // ENTRA-WON: the link exists, so Entra owns these fields. Hudu's
          // change is declined, so its clock is acknowledged (no later run can
          // read it as new) — but NOT AlgaPSA's: stamping alga_updated_at here
          // told the push the contact was already in sync and an Entra-sourced
          // edit then never reached Hudu, which is the whole point of the push.
          if (entraOwned.has(contactId)) {
            counts.entraSkipped += 1;
            await stamp(mappingRow, {
              hudu_archived: false,
              hudu_updated_at: isoOrNull(person.updated_at),
            });
            continue;
          }

          const pullHash = huduPayloadHash(projection);

          // A contact created from this person moments ago IS the projection:
          // there is nothing to pull into it. Stamp both fingerprints now so
          // the push phase recognises its own work instead of writing the same
          // values straight back to Hudu.
          if (justCreated) {
            await stamp(mappingRow, {
              stale: false,
              alga_missing: false,
              hudu_archived: false,
              last_pull_hash: pullHash,
              last_push_hash: contactPushHash(contact, fieldMap),
              hudu_updated_at: isoOrNull(person.updated_at),
              alga_updated_at: isoOrNull(contact.updated_at),
              ...conflictClearedPatch(),
            });
            continue;
          }
          // ECHO SUPPRESSION (two_way only — a pull-only sync never writes to
          // Hudu, so there is no echo to suppress and Hudu stays authoritative
          // over local edits). The Hudu record is byte-identical to the one we
          // last applied, so there is nothing new on that side.
          //
          // ONLY Hudu's clock is acknowledged here. Stamping alga_updated_at
          // too recorded the AlgaPSA row as synced when nothing had been
          // synced, so the push that follows read `algaChanged: false` and a
          // local edit was never sent to Hudu — two_way silently lost every
          // AlgaPSA-side change whose Hudu counterpart had not moved.
          if (direction === 'two_way' && mappingRow?.metadata?.last_pull_hash === pullHash) {
            counts.skipped += 1;
            await stamp(mappingRow, {
              hudu_archived: false,
              hudu_updated_at: isoOrNull(person.updated_at),
            });
            continue;
          }

          // two_way: only write when Hudu is the winner for this record. A link
          // that has never synced has no history, so recordedSyncTimestamps
          // reports both sides unknown and the decision is plain newest-wins.
          if (direction === 'two_way') {
            const winner = resolveSyncWinner({
              algaUpdatedAt: contact.updated_at,
              huduUpdatedAt: person.updated_at ?? null,
              ...recordedSyncTimestamps(mappingRow?.metadata),
            });
            if (winner === 'conflict') {
              // BOTH sides moved: park it. Neither change is applied, and the
              // live pair is snapshotted so a later resolution can acknowledge
              // the losing side without another Hudu read.
              countConflict(mappingRow!.id);
              await stamp(
                mappingRow,
                conflictDetectedPatch({
                  algaUpdatedAt: isoOrNull(contact.updated_at),
                  huduUpdatedAt: isoOrNull(person.updated_at),
                  detectedAt: syncedAt,
                })
              );
              continue;
            }
            if (winner !== 'hudu') {
              counts.skipped += 1;
              continue;
            }
          }

          // A person that went archived→live in Hudu is the ONLY thing that
          // reactivates a contact, and only under the mirror policy: a tenant
          // that deactivated a contact on purpose must not have it resurrected
          // on every run.
          const reactivate =
            deactivation === 'mirror' && mappingRow?.metadata?.hudu_archived === true;
          const patch = contactPullPatch(contact, projection, { reactivate });
          if (Object.keys(patch).length === 0) {
            counts.skipped += 1;
          } else {
            await applyContactPatch(knex, tenant, actorUserId, contact, patch);
            counts.updated += 1;
          }
          const refreshed = (await readContact(knex, tenant, contactId)) ?? contact;
          contactById.set(contactId, refreshed);
          await stamp(mappingRow, {
            hudu_name: person.name,
            hudu_email: projection.email,
            stale: false,
            alga_missing: false,
            hudu_archived: false,
            last_pull_hash: pullHash,
            // Stamp the PUSH shape too: the record we just wrote must not read
            // as a local change on the next push.
            last_push_hash: contactPushHash(refreshed, fieldMap),
            hudu_updated_at: isoOrNull(person.updated_at),
            alga_updated_at: isoOrNull(refreshed.updated_at),
            ...conflictClearedPatch(),
          });
        } catch (error) {
          counts.failed += 1;
          noteIssue(await describePullFailure(knex, tenant, person, fieldMap, error));
          logger.warn('[HuduContactSyncCore] pull failed for one person', {
            tenant,
            clientId,
            huduAssetId: person.id,
            error: toErrorMessage(error),
          });
        }
      }
    }

    // ---- Push: contact → Hudu person (create/update) ----
    if (directionPushes(direction)) {
      // New people are created in the FIRST designated layout; a person we
      // already link keeps the layout it lives in (see targetLayoutId).
      const createLayoutId = config.layoutIds[0];
      // Hudu RAISES on a custom-field label the layout does not define, which
      // would fail every push for this client. Read each layout we actually
      // write to (once) and drop unknown labels instead — reported in the log,
      // counted as a failure only when the write itself fails. Per layout, not
      // once per run: a tenant may designate several People layouts, and
      // filtering a layout-22 person against layout 21's labels dropped fields
      // that exist and sent fields that do not (a 422 on every run).
      const labelCache = new Map<number, Set<string> | undefined>();
      const labelsFor = async (layoutId: number): Promise<Set<string> | undefined> => {
        if (!labelCache.has(layoutId)) {
          labelCache.set(layoutId, await allowedPushLabels(client, layoutId, tenant));
        }
        return labelCache.get(layoutId);
      };
      const droppedReport = new Map<number, Set<string>>();
      const noteDropped = (layoutId: number, labels: string[]): void => {
        if (labels.length === 0) return;
        const seen = droppedReport.get(layoutId) ?? new Set<string>();
        for (const label of labels) seen.add(label);
        droppedReport.set(layoutId, seen);
      };

      /**
       * LINK BEFORE CREATE. Adopt the Hudu person this contact already is,
       * instead of creating a second one: exact email auto-links (the pull's
       * rule), a fuzzy NAME match is parked for review (same rule again — a
       * duplicate person is as unrecoverable as a wrong overwrite, and nothing
       * in AlgaPSA can delete either).
       *
       * An ARCHIVED match is parked too, whatever the match quality. Hudu lists
       * its soft-deleted people, so a tenant whose People layout holds archived
       * ex-staff matched an active contact to a record no write should ever
       * reach; and whether that person should come back in Hudu or be replaced
       * by a new one is a decision with no undo, so a human takes it.
       */
      const linkBeforeCreate = async (
        contact: AlgaContactRow
      ): Promise<
        { kind: 'none' } | { kind: 'linked'; mapping: HuduContactMappingRow } | { kind: 'failed' }
      > => {
        const suggestion = suggestionByContactId.get(contact.contact_name_id);
        if (!suggestion) return { kind: 'none' };
        const person = personById.get(String(suggestion.personId));
        // Claimed by another contact during this very run ⇒ not ours to take.
        if (!person || mappingByPersonId.has(String(person.id))) return { kind: 'none' };
        const archived = person.archived === true;
        const parked = archived || suggestion.source === 'fuzzy_name';
        const write = await setHuduContactMappingRow(knex, tenant, {
          contactId: contact.contact_name_id,
          huduAssetId: person.id,
          huduCompanyId,
          pending: parked,
          metadata: {
            hudu_name: person.name,
            hudu_email: projectHuduPerson(person, fieldMap).email,
            asset_layout_id: person.asset_layout_id ?? null,
            url: buildHuduRecordUrl(person, config.baseUrl),
            hudu_updated_at: isoOrNull(person.updated_at),
            match_source: suggestion.source,
            match_confidence: suggestion.confidence,
            // Badged Stale next to Needs review, so the card says why the link
            // is inert rather than leaving an admin to guess.
            ...(archived ? { stale: true, hudu_archived: true } : {}),
          },
        });
        if (!write.ok) {
          // Creating the person anyway is exactly the duplicate this guard
          // exists to prevent, so the record waits for the next run instead.
          // (The EE tsconfig does not narrow this union on `!ok`.)
          const refusal = (write as { message?: string }).message ?? 'the link could not be written';
          noteIssue(`Contact "${contact.full_name}": ${refusal}`);
          return { kind: 'failed' };
        }
        mappingByPersonId.set(String(person.id), write.mapping);
        mappingByContactId.set(contact.contact_name_id, write.mapping);
        if (archived) {
          noteIssue(
            `Contact "${contact.full_name}": the matching Hudu person "${person.name}" is archived, so the link is parked for review. Restore the person in Hudu and confirm the link, or clear the link to create a new person.`
          );
        }
        return { kind: 'linked', mapping: write.mapping };
      };

      for (const listed of contacts) {
        // The pull may have just rewritten this contact; push what the row
        // HOLDS now, not the values read before the pull phase ran.
        const contact = contactById.get(listed.contact_name_id) ?? listed;
        try {
          let mapping = await alignRealm(
            knex,
            tenant,
            mappingByContactId.get(contact.contact_name_id) ?? null,
            huduCompanyId
          );
          if (!mapping) {
            // A shared mailbox is not a person: never linked, never created.
            // Nothing is written here, so there is nothing to park either —
            // the pull, which WOULD otherwise adopt one, parks the candidate
            // for review. An existing link (confirmed, or made by hand) is
            // still maintained below.
            if (isSharedMailboxContact(contact)) {
              counts.skipped += 1;
              continue;
            }
            const linked = await linkBeforeCreate(contact);
            if (linked.kind === 'failed') {
              counts.failed += 1;
              continue;
            }
            if (linked.kind === 'linked') mapping = linked.mapping;
          }
          // A parked fuzzy link is inert until a human confirms it.
          if (isPendingHuduContactMapping(mapping)) {
            countReview(mapping!.id);
            continue;
          }
          // A parked conflict is inert in this direction too (the pull may have
          // flagged it moments ago; countConflict counts the record once).
          if (isConflictedHuduContactMapping(mapping)) {
            countConflict(mapping!.id);
            continue;
          }
          if (!contact.full_name) {
            counts.skipped += 1;
            continue;
          }
          // Fingerprint the AlgaPSA-side values, unfiltered, so it stays
          // comparable whatever the layout currently defines.
          const pushHash = contactPushHash(contact, fieldMap);

          if (!mapping) {
            if (contact.is_inactive === true) {
              // Never create an archived person; nothing to mirror yet.
              counts.skipped += 1;
              continue;
            }
            const payload = buildContactPushPayload(
              contact,
              fieldMap,
              await labelsFor(createLayoutId)
            );
            noteDropped(createLayoutId, payload.droppedLabels);
            const created = await client.createAsset(Number(huduCompanyId), {
              name: payload.name,
              asset_layout_id: createLayoutId,
              custom_fields: payload.custom_fields,
            });
            const write = await setHuduContactMappingRow(knex, tenant, {
              contactId: contact.contact_name_id,
              huduAssetId: created.id,
              huduCompanyId,
              metadata: {
                hudu_name: created.name,
                hudu_email: payload.custom_fields[fieldMap.email ?? ''] as string | null,
                asset_layout_id: createLayoutId,
                url: buildHuduRecordUrl(created, config.baseUrl),
                last_push_hash: pushHash,
                last_pull_hash: huduPayloadHash(projectHuduPerson(created, fieldMap)),
                hudu_archived: created.archived === true,
                hudu_updated_at: isoOrNull(created.updated_at),
                alga_updated_at: isoOrNull(contact.updated_at),
              },
            });
            if (!write.ok) {
              counts.failed += 1;
              continue;
            }
            mappingByContactId.set(contact.contact_name_id, write.mapping);
            mappingByPersonId.set(String(created.id), write.mapping);
            counts.pushedCreated += 1;
            continue;
          }

          const person = personById.get(mapping.external_entity_id) ?? null;
          if (!person) {
            // The mapped Hudu person is not in the designated layouts any more
            // (deleted, archived out of reach, or moved to another company).
            // The end-of-run sweep flags the mapping stale; writing to it here
            // would 404 on every single run.
            counts.skipped += 1;
            continue;
          }
          if (person.archived === true) {
            // Soft-deleted in Hudu: no field write, and the `stale` flag the
            // pull sets for this same person is NOT cleared here. The record
            // waits for an admin to restore the person in Hudu (or to clear
            // the link, which lets the next run create a live one).
            await flagArchivedPerson(mapping);
            continue;
          }
          if (contact.is_inactive === true && deactivation === 'mirror') {
            // Already-archived people never reach this line (handled above).
            await client.archiveAsset(Number(huduCompanyId), Number(mapping.external_entity_id));
            counts.pushedUpdated += 1;
            await stamp(mapping, { stale: true, hudu_archived: true });
            continue;
          }

          // ECHO SUPPRESSION: our values are byte-identical to the ones we last
          // pushed AND the Hudu record has not moved since. If Hudu drifted we
          // re-assert, which is the whole point of a push direction.
          //
          // Nothing is left to send, so a two_way run acknowledges the AlgaPSA
          // clock (the mirror of the pull's own echo stamp). Without it a later
          // Hudu edit read as "both sides changed" and parked a conflict over an
          // AlgaPSA change that had in fact already been delivered. Only
          // two_way computes a winner, so a push-only run stays write-free here
          // instead of re-stamping every unchanged contact on every run.
          const huduUnchanged =
            isoOrNull(person.updated_at) === (mapping.metadata?.hudu_updated_at ?? null);
          if (mapping.metadata?.last_push_hash === pushHash && huduUnchanged) {
            counts.skipped += 1;
            if (direction === 'two_way') {
              await stamp(mapping, { alga_updated_at: isoOrNull(contact.updated_at) });
            }
            continue;
          }

          // Same first-link rule as the pull: with no fingerprint recorded
          // there is no history, so newest-wins decides rather than the
          // half-stamped creation metadata (which always read as "AlgaPSA
          // changed" and overwrote the Hudu person on the first run).
          if (direction === 'two_way') {
            const winner = resolveSyncWinner({
              algaUpdatedAt: contact.updated_at,
              huduUpdatedAt: person.updated_at ?? null,
              ...recordedSyncTimestamps(mapping.metadata),
            });
            if (winner === 'conflict') {
              // Park it; never write the configured side over the other one.
              countConflict(mapping.id);
              await stamp(
                mapping,
                conflictDetectedPatch({
                  algaUpdatedAt: isoOrNull(contact.updated_at),
                  huduUpdatedAt: isoOrNull(person.updated_at),
                  detectedAt: syncedAt,
                })
              );
              continue;
            }
            if (winner !== 'alga') {
              counts.skipped += 1;
              continue;
            }
          }

          // Filter against the layout THIS person lives in, not the layout new
          // people are created in: they are the same layout for most tenants
          // and different labels for a tenant with two People layouts.
          const targetLayoutId = Number(person.asset_layout_id ?? createLayoutId);
          const payload = buildContactPushPayload(
            contact,
            fieldMap,
            await labelsFor(targetLayoutId)
          );
          noteDropped(targetLayoutId, payload.droppedLabels);

          const updated = await client.updateAsset(
            Number(huduCompanyId),
            Number(mapping.external_entity_id),
            { name: payload.name, custom_fields: payload.custom_fields }
          );
          counts.pushedUpdated += 1;
          await stamp(mapping, {
            hudu_name: updated.name,
            stale: false,
            hudu_archived: updated.archived === true,
            last_push_hash: pushHash,
            // Stamp the PULL shape too, from Hudu's own response: what we just
            // wrote must not read as a remote change on the next pull.
            last_pull_hash: huduPayloadHash(projectHuduPerson(updated, fieldMap)),
            hudu_updated_at: isoOrNull(updated.updated_at),
            alga_updated_at: isoOrNull(contact.updated_at),
            ...conflictClearedPatch(),
          });
        } catch (error) {
          counts.failed += 1;
          noteIssue(`Contact "${contact.full_name}": ${toErrorMessage(error)}`);
          logger.warn('[HuduContactSyncCore] push failed for one contact', {
            tenant,
            clientId,
            contactId: contact.contact_name_id,
            error: toErrorMessage(error),
          });
        }
      }

      for (const [layoutId, labels] of droppedReport) {
        logger.warn('[HuduContactSyncCore] field-map labels are not on the Hudu layout', {
          tenant,
          clientId,
          layoutId,
          labels: [...labels],
        });
      }
    }

    // ---- Mapped people that vanished from Hudu ⇒ stale, never deleted ----
    for (const row of mappingRows) {
      // Read through the in-run cache so a row this run already flagged is not
      // counted a second time.
      const mapping = mappingByPersonId.get(row.external_entity_id) ?? row;
      if (personById.has(mapping.external_entity_id)) continue;
      if (mapping.metadata?.stale === true) continue;
      counts.stale += 1;
      await stamp(mapping, { stale: true });
    }

    if (issuesOmitted > 0) {
      issues.push(`…and ${issuesOmitted} more records with problems (see the server log).`);
    }

    logger.info('[HuduContactSyncCore] sync completed', {
      tenant,
      clientId,
      huduCompanyId,
      direction,
      ...counts,
    });

    return { state: 'ok', syncedAt, issues, ...counts };
  } catch (error) {
    logger.error('[HuduContactSyncCore] syncHuduClientContacts failed', {
      tenant,
      clientId,
      error: toErrorMessage(error),
    });
    return errorResult(error);
  }
}

// ============ Contact read/write helpers ============

type AlgaAlgaContactRows = AlgaContactRow[];

async function listClientContacts(
  knex: Knex,
  tenant: string,
  clientId: string
): Promise<AlgaAlgaContactRows> {
  // Shared mailboxes are READ (so a Hudu person sharing the address links to
  // one instead of failing the tenant-wide email uniqueness) but never pushed
  // as people — see isSharedMailboxContact.
  const rows = await tenantDb(knex, tenant).table('contacts')
    .where({ client_id: clientId })
    .select(
      'contact_name_id',
      'full_name',
      'email',
      'role',
      'notes',
      'is_inactive',
      'contact_kind',
      'updated_at'
    );
  return withDefaultPhones(knex, tenant, rows as AlgaAlgaContactRows);
}

async function readContact(
  knex: Knex,
  tenant: string,
  contactId: string
): Promise<AlgaContactRow | null> {
  // contact_kind included: this row replaces the listed one in the push's
  // cache, and a row without the kind would read as a person.
  const row = await tenantDb(knex, tenant).table('contacts')
    .where({ contact_name_id: contactId })
    .first(
      'contact_name_id',
      'full_name',
      'email',
      'role',
      'notes',
      'is_inactive',
      'contact_kind',
      'updated_at'
    );
  if (!row) return null;
  const [hydrated] = await withDefaultPhones(knex, tenant, [row as AlgaContactRow]);
  return hydrated;
}

/**
 * Attach each contact's phone rows: the default number the push carries, and
 * the full set the pull has to preserve (it cannot hand ContactModel one row —
 * see mergeHuduPhoneNumbers).
 */
async function withDefaultPhones(
  knex: Knex,
  tenant: string,
  contacts: AlgaAlgaContactRows
): Promise<AlgaAlgaContactRows> {
  if (contacts.length === 0) return contacts;
  const db = tenantDb(knex, tenant);
  const rows = await db.table('contact_phone_numbers')
    .whereIn('contact_name_id', contacts.map((contact) => contact.contact_name_id))
    .orderBy([{ column: 'is_default', order: 'desc' }, { column: 'display_order', order: 'asc' }])
    .select(
      'contact_name_id',
      'contact_phone_number_id',
      'phone_number',
      'extension',
      'canonical_type',
      'custom_phone_type_id',
      'is_default',
      'display_order'
    );

  // Custom types are stored by id; the label is what ContactModel's input shape
  // takes back, so resolve the few that are in play (none in the common case).
  const typeIds = [
    ...new Set(
      (rows as Array<{ custom_phone_type_id?: string | null }>)
        .map((row) => row.custom_phone_type_id)
        .filter((id): id is string => Boolean(id))
    ),
  ];
  const labelByTypeId = new Map<string, string>();
  if (typeIds.length > 0) {
    const definitions = await db.table('contact_phone_type_definitions')
      .whereIn('contact_phone_type_id', typeIds)
      .select('contact_phone_type_id', 'label');
    for (const definition of definitions as Array<{ contact_phone_type_id: string; label: string }>) {
      labelByTypeId.set(String(definition.contact_phone_type_id), definition.label);
    }
  }

  const rowsByContact = new Map<string, AlgaContactPhoneRow[]>();
  for (const row of rows as Array<
    AlgaContactPhoneRow & { contact_name_id: string; custom_phone_type_id?: string | null }
  >) {
    const list = rowsByContact.get(row.contact_name_id) ?? [];
    list.push({
      contact_phone_number_id: row.contact_phone_number_id,
      phone_number: row.phone_number,
      extension: row.extension ?? null,
      canonical_type: row.canonical_type ?? null,
      custom_type: row.custom_phone_type_id
        ? labelByTypeId.get(String(row.custom_phone_type_id)) ?? null
        : null,
      is_default: row.is_default === true,
      display_order: Number(row.display_order ?? 0),
    });
    rowsByContact.set(row.contact_name_id, list);
  }
  return contacts.map((contact) => {
    const phones = rowsByContact.get(contact.contact_name_id) ?? [];
    return {
      ...contact,
      phone_rows: phones,
      default_phone_number: phones[0]?.phone_number ?? null,
    };
  });
}

/** ContactModel stores the primary email lower-cased; compare the way it writes. */
function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
}

/**
 * Only the fields the Hudu pull owns, and only where they actually differ.
 *
 * Two things this deliberately does NOT do: it never deletes a phone number
 * the contact already has, and it never flips `is_inactive` back to false
 * except on a real archived→live transition (`reactivate`).
 */
export function contactPullPatch(
  contact: AlgaContactRow,
  projection: HuduContactProjection,
  options: { reactivate?: boolean } = {}
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (projection.full_name && projection.full_name !== contact.full_name) {
    patch.full_name = projection.full_name;
  }
  // Case-only differences are NOT a change: Hudu keeps an AD export's
  // `John.Smith@acme.com` verbatim, so a verbatim compare re-wrote (and
  // re-counted) every such contact on every run, for ever.
  if (projection.email && !sameEmail(projection.email, contact.email)) {
    patch.email = projection.email;
  }
  if (projection.role && projection.role !== (contact.role ?? null)) {
    patch.role = projection.role;
  }
  if (projection.notes && projection.notes !== (contact.notes ?? null)) {
    patch.notes = projection.notes;
  }
  const phones = mergeHuduPhoneNumbers(contact.phone_rows, projection.phone);
  if (phones) {
    patch.phone_numbers = phones;
  }
  if (options.reactivate && contact.is_inactive === true) {
    patch.is_inactive = false;
  }
  return patch;
}

async function createContactFromHuduPerson(
  knex: Knex,
  tenant: string,
  actorUserId: string,
  clientId: string,
  projection: HuduContactProjection
): Promise<string> {
  return withTransaction(knex, async (trx) => {
    const created = await ContactModel.createContact(
      {
        full_name: projection.full_name,
        email: projection.email ?? undefined,
        client_id: clientId,
        role: projection.role ?? undefined,
        notes: projection.notes ?? undefined,
        phone_numbers: phoneRows(projection.phone) ?? [],
        is_inactive: false,
      },
      tenant,
      trx,
      // Hudu People assets routinely carry no email; a nameless person is the
      // only shape we refuse (handled by the caller).
      { allowMissingEmail: true }
    );
    const contactId = String(created.contact_name_id);
    const finalRow = await ContactModel.getContactById(contactId, tenant, trx);
    queueContactCreated(trx, tenant, (finalRow ?? created) as never, { actorUserId });
    return contactId;
  });
}

async function applyContactPatch(
  knex: Knex,
  tenant: string,
  actorUserId: string,
  contact: AlgaContactRow,
  patch: Record<string, unknown>
): Promise<void> {
  // Every key the patch carries is a public contact field, `phone_numbers`
  // included — the UI's own update action passes it the same way. Withholding
  // it made a phone-only pull announce nothing at all: buildContactUpdatedPayload
  // drops `updated_at`, so the old fallback produced an empty `updatedFields`
  // and CONTACT_UPDATED was never published. The contact's new number then
  // stayed out of the search index (phone tokens are part of the indexed body)
  // and no workflow subscribed to the event ever heard about it.
  const eventKeys = Object.keys(patch);
  await withTransaction(knex, async (trx) => {
    await trackContactUpdates(
      trx,
      tenant,
      [contact.contact_name_id],
      eventKeys,
      async () => {
        await ContactModel.updateContact(contact.contact_name_id, patch as never, tenant, trx, {
          actorUserId,
          source: 'hudu_sync',
        });
      },
      { actorUserId }
    );
  });
}

// ============ Failure explanations ============

/**
 * Name the record and say what actually stopped it.
 *
 * The one failure a correctly configured sync still hits is a contact email
 * that already belongs to a DIFFERENT client's contact: emails are unique
 * per tenant (plus a primary-email trigger), so ContactModel refuses the
 * create. That repeated on every run as a bare "1 failed" with the reason only
 * in the server log, which no admin reads.
 */
async function describePullFailure(
  knex: Knex,
  tenant: string,
  person: HuduAsset,
  fieldMap: HuduContactFieldMap,
  error: unknown
): Promise<string> {
  const message = toErrorMessage(error);
  const name = String(person.name ?? '').trim() || `#${person.id}`;
  const email = projectHuduPerson(person, fieldMap).email;
  if (!/EMAIL_EXISTS/i.test(message) || !email) {
    return `Hudu person "${name}": ${message}`;
  }
  const owner = await findContactByEmail(knex, tenant, email);
  const held = owner
    ? `the contact "${owner.full_name}"${owner.client_name ? ` at ${owner.client_name}` : ''}`
    : 'another contact in this tenant';
  return (
    `Hudu person "${name}" (${email}): that email already belongs to ${held}. ` +
    'Contact emails are unique per tenant — link the two records by hand, or change one of the addresses.'
  );
}

/** The contact holding an email address, with its client's name when readable. */
async function findContactByEmail(
  knex: Knex,
  tenant: string,
  email: string
): Promise<{ full_name: string; client_name: string | null } | null> {
  try {
    const db = tenantDb(knex, tenant);
    const contact = await db.table('contacts')
      .where({ email: email.trim().toLowerCase() })
      .first('full_name', 'client_id');
    if (!contact) return null;
    const client = contact.client_id
      ? await db.table('clients').where({ client_id: contact.client_id }).first('client_name')
      : null;
    return {
      full_name: String(contact.full_name ?? '').trim(),
      client_name: client?.client_name ? String(client.client_name) : null,
    };
  } catch {
    // Diagnostics must never turn into a second failure.
    return null;
  }
}

// ============ Mapping bookkeeping ============

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Push fingerprint: the AlgaPSA-side payload, layout-independent. */
function contactPushHash(contact: AlgaContactRow, fieldMap: HuduContactFieldMap): string {
  const { name, custom_fields: customFields } = buildContactPushPayload(contact, fieldMap);
  return huduPayloadHash({ name, custom_fields: customFields });
}

/**
 * Normalized labels the push layout actually defines. `undefined` means "could
 * not read the layout" — the payload is then sent exactly as configured rather
 * than silently stripped.
 */
async function allowedPushLabels(
  client: HuduClient,
  layoutId: number,
  tenant: string
): Promise<Set<string> | undefined> {
  try {
    const layout = await client.getAssetLayout(Number(layoutId));
    const keys = (layout?.fields ?? [])
      .map((field) => deriveAssetFieldKey(field?.label))
      .filter((key) => key.length > 0);
    return keys.length > 0 ? new Set(keys) : undefined;
  } catch (error) {
    logger.warn('[HuduContactSyncCore] could not read the push layout fields', {
      tenant,
      layoutId,
      error: toErrorMessage(error),
    });
    return undefined;
  }
}

/**
 * Re-stamp a mapping row found outside the client's current Hudu company. The
 * link is kept (the person is the same person); only the recorded realm moves,
 * so the row stays visible to its own realm's query next run.
 */
async function alignRealm(
  knex: Knex,
  tenant: string,
  mapping: HuduContactMappingRow | null,
  huduCompanyId: string
): Promise<HuduContactMappingRow | null> {
  if (!mapping || mapping.external_realm_id === String(huduCompanyId)) return mapping;
  await realignHuduContactMappingRealm(knex, tenant, mapping.id, huduCompanyId);
  logger.info('[HuduContactSyncCore] re-aligned a contact mapping to the client’s Hudu company', {
    tenant,
    mappingId: mapping.id,
    from: mapping.external_realm_id,
    to: String(huduCompanyId),
  });
  return { ...mapping, external_realm_id: String(huduCompanyId) };
}
