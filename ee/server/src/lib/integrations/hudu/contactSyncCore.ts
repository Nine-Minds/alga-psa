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
 *   changed ⇒ the configured conflict_winner, flagged on the mapping row).
 *
 * Invariants that keep a two-way sync honest:
 * - ENTRA-WON: a contact with an active entra_contact_links row never takes
 *   field writes from Hudu (counted as entraSkipped). Entra owns those fields.
 * - ECHO SUPPRESSION: a write is skipped when its payload hash equals the
 *   fingerprint stored for that direction, so our own write never re-triggers
 *   the opposite direction on the next run.
 * - NO DELETES: a missing or archived Hudu person flags the mapping `stale`.
 */

import logger from '@alga-psa/core/logger';
import { createTenantKnex } from 'server/src/lib/db';
import type { Knex } from 'knex';
import { tenantDb, withTransaction } from '@alga-psa/db';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { queueContactCreated, trackContactUpdates } from '@alga-psa/shared/lib/contacts/contactEvents';
import type { ContactPhoneNumberInput } from '@alga-psa/types';
import { createHuduClient, HuduRequestError } from './huduClient';
import type { HuduErrorKind } from './huduClient';
import { getHuduIntegration } from './huduIntegrationRepository';
import { resolveHuduCompanyIdForClient } from './companyMapping';
import { contactDesignatedLayoutIds, parseAssetLayoutTypeMap } from './assetLayoutMapShared';
import { deriveAssetFieldKey } from './layoutFieldSchema';
import { buildHuduRecordUrl } from './referenceData';
import {
  directionPulls,
  directionPushes,
  parseHuduContactSync,
  type HuduContactFieldMap,
  type HuduContactSyncSettings,
} from './contactFieldMap';
import {
  getHuduContactMappingRows,
  setHuduContactMappingRow,
  suggestHuduContactMappings,
  updateHuduContactMappingMetadata,
  type AlgaMatcherContact,
  type HuduContactMappingRow,
} from './contactMapping';
import { huduPayloadHash, resolveSyncWinner } from './syncFingerprint';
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
  /** Records where both sides changed since the last sync. */
  conflicts: number;
  /** Per-record failures that did not abort the client. */
  failed: number;
}

export type HuduContactSyncResult =
  | ({ state: 'ok'; syncedAt: string } & HuduContactSyncCounts)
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
    email: read(fieldMap.email) ?? asPlainText(asset.primary_mail) ?? null,
    phone: read(fieldMap.phone),
    role: read(fieldMap.role),
    notes: read(fieldMap.notes),
  };
}

interface AlgaContactRow {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  role: string | null;
  notes: string | null;
  is_inactive: boolean | null;
  updated_at: Date | string | null;
  default_phone_number?: string | null;
}

/** The AlgaPSA-side payload a push sends (also the push fingerprint input). */
export function buildContactPushPayload(
  contact: AlgaContactRow,
  fieldMap: HuduContactFieldMap
): { name: string; custom_fields: Record<string, unknown> } {
  const custom: Record<string, unknown> = {};
  const put = (label: string | undefined, value: string | null | undefined) => {
    if (!label) return;
    if (value === null || value === undefined || value === '') return;
    custom[label] = value;
  };
  put(fieldMap.email, contact.email);
  put(fieldMap.phone, contact.default_phone_number ?? null);
  put(fieldMap.role, contact.role);
  put(fieldMap.notes, contact.notes);
  return { name: contact.full_name, custom_fields: custom };
}

function phoneRows(phone: string | null): ContactPhoneNumberInput[] | undefined {
  if (!phone) return undefined;
  return [{ phone_number: phone, canonical_type: 'mobile', is_default: true }];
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
    layoutIds: settings.layout_ids.length > 0 ? settings.layout_ids : designated,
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

    const { direction, field_map: fieldMap, deactivation, conflict_winner } = config.settings;
    const counts = emptyContactSyncCounts();
    const syncedAt = new Date().toISOString();

    // Hudu side: one request per designated layout, sequential (300 req/min).
    const client = await createHuduClient(tenant);
    const people: HuduAsset[] = [];
    for (const layoutId of config.layoutIds) {
      const page = await client.getAssets(Number(huduCompanyId), { asset_layout_id: layoutId });
      people.push(...page);
    }
    const personById = new Map(people.map((person) => [String(person.id), person]));

    // AlgaPSA side.
    const mappingRows = await getHuduContactMappingRows(knex, tenant, { huduCompanyId });
    const contacts: AlgaAlgaContactRows = await listClientContacts(knex, tenant, clientId);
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

    // ---- Pull: Hudu person → contact (create/link, then fields) ----
    if (directionPulls(direction)) {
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

      for (const person of people) {
        try {
          const mapping = mappingByPersonId.get(String(person.id)) ?? null;
          if (person.archived === true) {
            if (mapping) {
              counts.stale += 1;
              await flagStale(knex, tenant, mapping, syncedAt);
              if (deactivation === 'mirror') {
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
          if (!contactId) {
            const suggestion = suggestions.get(person.id);
            if (suggestion && suggestion.source !== 'mapping') {
              contactId = suggestion.contact_id;
            } else if (!suggestion) {
              contactId = await createContactFromHuduPerson(
                knex,
                tenant,
                actorUserId,
                clientId,
                projection
              );
              counts.created += 1;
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
                hudu_updated_at: person.updated_at ?? null,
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

          const contact = contactById.get(contactId) ?? (await readContact(knex, tenant, contactId));
          if (!contact) {
            counts.failed += 1;
            continue;
          }
          contactById.set(contactId, contact);

          // ENTRA-WON: the link exists, so Entra owns these fields.
          if (entraOwned.has(contactId)) {
            counts.entraSkipped += 1;
            await stampFingerprints(knex, tenant, mappingRow, {
              hudu_updated_at: person.updated_at ?? null,
              alga_updated_at: isoOrNull(contact.updated_at),
            }, syncedAt);
            continue;
          }

          const pullHash = huduPayloadHash(projection);
          // ECHO SUPPRESSION: this is our own push coming back.
          if (mappingRow?.metadata?.last_push_hash === pullHash) {
            counts.skipped += 1;
            await stampFingerprints(knex, tenant, mappingRow, {
              hudu_updated_at: person.updated_at ?? null,
              alga_updated_at: isoOrNull(contact.updated_at),
            }, syncedAt);
            continue;
          }

          // two_way: only write when Hudu is the winner for this record.
          if (direction === 'two_way') {
            const winner = resolveSyncWinner({
              algaUpdatedAt: contact.updated_at,
              huduUpdatedAt: person.updated_at ?? null,
              lastAlgaUpdatedAt: mappingRow?.metadata?.alga_updated_at ?? null,
              lastHuduUpdatedAt: mappingRow?.metadata?.hudu_updated_at ?? null,
            });
            if (winner === 'conflict') {
              counts.conflicts += 1;
              await stampFingerprints(knex, tenant, mappingRow, {
                conflict: true,
                conflict_at: syncedAt,
              }, syncedAt);
              if (conflict_winner === 'alga') {
                counts.skipped += 1;
                continue;
              }
            } else if (winner !== 'hudu') {
              counts.skipped += 1;
              continue;
            }
          }

          const patch = contactPullPatch(contact, projection);
          if (Object.keys(patch).length === 0) {
            counts.skipped += 1;
          } else {
            await applyContactPatch(knex, tenant, actorUserId, contact, patch);
            counts.updated += 1;
          }
          const refreshed = await readContact(knex, tenant, contactId);
          if (refreshed) contactById.set(contactId, refreshed);
          await stampFingerprints(knex, tenant, mappingRow, {
            hudu_name: person.name,
            hudu_email: projection.email,
            stale: false,
            last_pull_hash: pullHash,
            hudu_updated_at: person.updated_at ?? null,
            alga_updated_at: isoOrNull(refreshed?.updated_at ?? contact.updated_at),
            conflict: false,
          }, syncedAt);
        } catch (error) {
          counts.failed += 1;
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
      const pushLayoutId = config.layoutIds[0];
      for (const contact of contacts) {
        try {
          const mapping = mappingByContactId.get(contact.contact_name_id) ?? null;
          const payload = buildContactPushPayload(contact, fieldMap);
          if (!payload.name) {
            counts.skipped += 1;
            continue;
          }
          const pushHash = huduPayloadHash(payload);

          if (!mapping) {
            if (contact.is_inactive === true) {
              // Never create an archived person; nothing to mirror yet.
              counts.skipped += 1;
              continue;
            }
            const created = await client.createAsset(Number(huduCompanyId), {
              name: payload.name,
              asset_layout_id: pushLayoutId,
              custom_fields: payload.custom_fields,
            });
            const write = await setHuduContactMappingRow(knex, tenant, {
              contactId: contact.contact_name_id,
              huduAssetId: created.id,
              huduCompanyId,
              metadata: {
                hudu_name: created.name,
                hudu_email: payload.custom_fields[fieldMap.email ?? ''] as string | null,
                asset_layout_id: pushLayoutId,
                url: buildHuduRecordUrl(created, config.baseUrl),
                last_push_hash: pushHash,
                hudu_updated_at: created.updated_at ?? null,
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
          if (contact.is_inactive === true && deactivation === 'mirror') {
            if (person && person.archived !== true) {
              await client.archiveAsset(Number(huduCompanyId), Number(mapping.external_entity_id));
              counts.pushedUpdated += 1;
              await stampFingerprints(knex, tenant, mapping, { stale: true }, syncedAt);
            } else {
              counts.skipped += 1;
            }
            continue;
          }

          // ECHO SUPPRESSION: identical to what we already pushed, or to what we
          // just pulled from Hudu.
          if (
            mapping.metadata?.last_push_hash === pushHash ||
            mapping.metadata?.last_pull_hash === pushHash
          ) {
            counts.skipped += 1;
            continue;
          }

          if (direction === 'two_way') {
            const winner = resolveSyncWinner({
              algaUpdatedAt: contact.updated_at,
              huduUpdatedAt: person?.updated_at ?? null,
              lastAlgaUpdatedAt: mapping.metadata?.alga_updated_at ?? null,
              lastHuduUpdatedAt: mapping.metadata?.hudu_updated_at ?? null,
            });
            if (winner === 'conflict' && conflict_winner !== 'alga') {
              counts.skipped += 1;
              continue;
            }
            if (winner !== 'alga' && winner !== 'conflict') {
              counts.skipped += 1;
              continue;
            }
          }

          const updated = await client.updateAsset(
            Number(huduCompanyId),
            Number(mapping.external_entity_id),
            { name: payload.name, custom_fields: payload.custom_fields }
          );
          counts.pushedUpdated += 1;
          await stampFingerprints(knex, tenant, mapping, {
            hudu_name: updated.name,
            stale: false,
            last_push_hash: pushHash,
            hudu_updated_at: updated.updated_at ?? null,
            alga_updated_at: isoOrNull(contact.updated_at),
            conflict: false,
          }, syncedAt);
        } catch (error) {
          counts.failed += 1;
          logger.warn('[HuduContactSyncCore] push failed for one contact', {
            tenant,
            clientId,
            contactId: contact.contact_name_id,
            error: toErrorMessage(error),
          });
        }
      }
    }

    // ---- Mapped people that vanished from Hudu ⇒ stale, never deleted ----
    for (const mapping of mappingRows) {
      if (personById.has(mapping.external_entity_id)) continue;
      if (mapping.metadata?.stale === true) continue;
      counts.stale += 1;
      await flagStale(knex, tenant, mapping, syncedAt);
    }

    logger.info('[HuduContactSyncCore] sync completed', {
      tenant,
      clientId,
      huduCompanyId,
      direction,
      ...counts,
    });

    return { state: 'ok', syncedAt, ...counts };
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
  const rows = await tenantDb(knex, tenant).table('contacts')
    .where({ client_id: clientId })
    .select('contact_name_id', 'full_name', 'email', 'role', 'notes', 'is_inactive', 'updated_at');
  return withDefaultPhones(knex, tenant, rows as AlgaAlgaContactRows);
}

async function readContact(
  knex: Knex,
  tenant: string,
  contactId: string
): Promise<AlgaContactRow | null> {
  const row = await tenantDb(knex, tenant).table('contacts')
    .where({ contact_name_id: contactId })
    .first('contact_name_id', 'full_name', 'email', 'role', 'notes', 'is_inactive', 'updated_at');
  if (!row) return null;
  const [hydrated] = await withDefaultPhones(knex, tenant, [row as AlgaContactRow]);
  return hydrated;
}

/** Attach each contact's default phone number (the single value the push carries). */
async function withDefaultPhones(
  knex: Knex,
  tenant: string,
  contacts: AlgaAlgaContactRows
): Promise<AlgaAlgaContactRows> {
  if (contacts.length === 0) return contacts;
  const rows = await tenantDb(knex, tenant).table('contact_phone_numbers')
    .whereIn('contact_name_id', contacts.map((contact) => contact.contact_name_id))
    .orderBy([{ column: 'is_default', order: 'desc' }, { column: 'display_order', order: 'asc' }])
    .select('contact_name_id', 'phone_number');
  const phoneByContact = new Map<string, string>();
  for (const row of rows as Array<{ contact_name_id: string; phone_number: string }>) {
    if (!phoneByContact.has(row.contact_name_id)) {
      phoneByContact.set(row.contact_name_id, row.phone_number);
    }
  }
  return contacts.map((contact) => ({
    ...contact,
    default_phone_number: phoneByContact.get(contact.contact_name_id) ?? null,
  }));
}

/** Only the fields the Hudu pull owns, and only where they actually differ. */
export function contactPullPatch(
  contact: AlgaContactRow,
  projection: HuduContactProjection
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (projection.full_name && projection.full_name !== contact.full_name) {
    patch.full_name = projection.full_name;
  }
  if (projection.email && projection.email !== (contact.email ?? null)) {
    patch.email = projection.email;
  }
  if (projection.role && projection.role !== (contact.role ?? null)) {
    patch.role = projection.role;
  }
  if (projection.notes && projection.notes !== (contact.notes ?? null)) {
    patch.notes = projection.notes;
  }
  if (projection.phone && projection.phone !== (contact.default_phone_number ?? null)) {
    patch.phone_numbers = phoneRows(projection.phone);
  }
  if (contact.is_inactive === true) {
    // A person that is live in Hudu again reactivates the contact.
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
  const eventKeys = Object.keys(patch).filter((key) => key !== 'phone_numbers');
  await withTransaction(knex, async (trx) => {
    await trackContactUpdates(
      trx,
      tenant,
      [contact.contact_name_id],
      eventKeys.length > 0 ? eventKeys : ['updated_at'],
      async () => {
        await ContactModel.updateContact(contact.contact_name_id, patch as never, tenant, trx);
      },
      { actorUserId }
    );
  });
}

// ============ Mapping bookkeeping ============

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function stampFingerprints(
  knex: Knex,
  tenant: string,
  mapping: HuduContactMappingRow | null,
  patch: Record<string, unknown>,
  syncedAt: string
): Promise<void> {
  if (!mapping) return;
  await updateHuduContactMappingMetadata(knex, tenant, mapping.id, patch, syncedAt);
}

async function flagStale(
  knex: Knex,
  tenant: string,
  mapping: HuduContactMappingRow,
  syncedAt: string
): Promise<void> {
  await updateHuduContactMappingMetadata(knex, tenant, mapping.id, { stale: true }, syncedAt);
}
