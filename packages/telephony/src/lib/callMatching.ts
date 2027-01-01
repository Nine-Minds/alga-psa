import { tenantDb, type TenantDb } from '@alga-psa/db';
import { loadMergedClients } from '@alga-psa/shared/lib/callClients';
import type { CallMatchCandidate, CallMatchResult, TelephonyCallRecordRow } from '../types';
import { normalizeToE164, phoneMatchCandidates } from './phoneNumbers';

/**
 * Caller recognition ladder (tenant-scoped, in order):
 *   1. `contact_phone_numbers.normalized_phone_number` → contact + its client
 *   2. `client_locations.phone` → client only
 *   3. nothing → unmatched
 *
 * Two or more contacts on the same number is `ambiguous`: shared switchboards
 * are common and guessing would attribute a call — and any ticket made from it
 * — to the wrong client. The candidates are kept for a human to resolve.
 *
 * NB: `normalized_phone_number` is a generated digits-only column (no '+'), and
 * `clients` has no phone column — the client-level number lives on
 * `client_locations`. Both differ from the PRD's assumptions; the ladder's
 * shape is unchanged.
 */

export interface MatchCallPartyInput {
  knex: any;
  tenantId: string;
  /** Any dialled form; normalized here so callers do not have to. */
  phoneNumber: string | null | undefined;
  defaultCountryCode?: string | null;
}

const UNMATCHED: CallMatchResult = {
  status: 'unmatched',
  contactId: null,
  clientId: null,
  candidates: [],
};

export async function matchCallParty(input: MatchCallPartyInput): Promise<CallMatchResult> {
  const e164 = normalizeToE164(input.phoneNumber, { defaultCountryCode: input.defaultCountryCode });
  const candidateKeys = phoneMatchCandidates(e164 ?? input.phoneNumber, {
    defaultCountryCode: input.defaultCountryCode,
  });
  if (candidateKeys.length === 0) {
    return UNMATCHED;
  }

  const db = tenantDb(input.knex, input.tenantId);

  const contactQuery = db.table('contact_phone_numbers as cpn')
    .whereIn('cpn.normalized_phone_number', candidateKeys);
  db.tenantJoin(contactQuery, 'contacts as c', 'cpn.contact_name_id', 'c.contact_name_id');
  db.tenantJoin(contactQuery, 'clients as parent', 'c.client_id', 'parent.client_id', { type: 'left' });
  const contactRows: Array<{
    contact_name_id: string;
    full_name: string | null;
    client_id: string | null;
  }> = await contactQuery
    // Legacy NULL flags are active. Client-less contacts remain eligible
    // for manual placement, but a missing or archived parent is not.
    .whereRaw('c.is_inactive IS NOT TRUE AND (c.client_id IS NULL OR (parent.client_id IS NOT NULL AND parent.is_inactive IS NOT TRUE))')
    .distinct('c.contact_name_id')
    .select('c.full_name', 'c.client_id');

  if (contactRows.length === 1) {
    const [row] = contactRows;
    return {
      status: 'matched',
      contactId: row.contact_name_id,
      clientId: row.client_id ?? null,
      candidates: [contactCandidate(row)],
    };
  }

  if (contactRows.length > 1) {
    return {
      status: 'ambiguous',
      contactId: null,
      clientId: null,
      candidates: contactRows.map(contactCandidate),
    };
  }

  // `client_locations.phone` has no normalized twin, so the digits are derived
  // in SQL (same expression contact_phone_numbers materializes) and compared
  // against the same candidate keys.
  const locations = db.table('client_locations as cl');
  db.tenantJoin(locations, 'clients as parent', 'cl.client_id', 'parent.client_id');
  const locationRows: Array<{ client_id: string }> = await locations
    .whereRaw('cl.is_active IS NOT FALSE AND parent.is_inactive IS NOT TRUE')
    .whereNotNull('cl.phone')
    .whereIn(
      input.knex.raw(`regexp_replace(btrim(cl.phone), '[^0-9]+', '', 'g')`),
      candidateKeys,
    )
    .distinct('cl.client_id');

  const clientIds = new Set<string>(locationRows.map((row) => row.client_id));

  if (clientIds.size === 1) {
    const [clientId] = [...clientIds];
    return {
      status: 'matched',
      contactId: null,
      clientId,
      candidates: [{ contactId: null, clientId, source: 'client_location_phone' }],
    };
  }

  if (clientIds.size > 1) {
    return {
      status: 'ambiguous',
      contactId: null,
      clientId: null,
      candidates: [...clientIds].map((clientId) => ({
        contactId: null,
        clientId,
        source: 'client_location_phone' as const,
      })),
    };
  }

  return UNMATCHED;
}

/** Every owner of this number is known, and none is the given client. A number
 * nobody owns, or one the client shares, does not contradict a ticket click. */
export function numberBelongsToAnotherClient(match: CallMatchResult, clientId: string): boolean {
  if (match.status === 'unmatched') return false;
  const owners = match.status === 'matched' ? [match.clientId] : match.candidates.map(candidate => candidate.clientId);
  return owners.length > 0 && owners.every(owner => owner && owner !== clientId);
}

// A contact can change clients without changing its ID. Hold the row
// through the transaction that creates a ticket or document association.
export async function isCurrentCallContact(db: TenantDb, contactId: string, clientId: string | null) {
  const contact = await db.table('contacts').where({ contact_name_id: contactId, client_id: clientId })
    .forUpdate().first('is_inactive');
  return Boolean(contact && contact.is_inactive !== true);
}

/**
 * The party to file a call under. A technician can correct the contact on the
 * interaction after the call is logged, and that correction wins over the
 * ledger. Returns null when the interaction names another client, or a contact
 * outside its client: call media must stay with its original client.
 */
export async function currentCallParty(
  db: TenantDb,
  record: Pick<TelephonyCallRecordRow, 'interaction_id' | 'matched_client_id' | 'matched_contact_id'>,
): Promise<{ clientId: string | null; contactId: string | null; interactionTicketId: string | null } | null> {
  const ledger = { clientId: record.matched_client_id, contactId: record.matched_contact_id, interactionTicketId: null };
  const interaction = record.interaction_id ? await db.table('interactions')
    .where({ interaction_id: record.interaction_id })
    .forUpdate().first('client_id', 'contact_name_id', 'ticket_id') : null;
  if (record.interaction_id && interaction?.client_id !== record.matched_client_id) {
    // A client merge moves the interaction. Any other difference is a correction.
    const survivor = record.matched_client_id && (await loadMergedClients(db)).get(record.matched_client_id);
    if (!survivor || survivor !== interaction?.client_id) return null;
  }

  const party = interaction ? {
    clientId: interaction.client_id,
    contactId: interaction.contact_name_id ?? null,
    interactionTicketId: interaction.ticket_id ?? null,
  } : ledger;
  if (party.contactId && !await isCurrentCallContact(db, party.contactId, party.clientId)) return null;
  return party;
}

export async function isActiveCallClient(knex: any, tenant: string, clientId: string): Promise<boolean> {
  const client = await tenantDb(knex, tenant).table('clients').where({ client_id: clientId }).first('is_inactive');
  return Boolean(client && client.is_inactive !== true);
}

function contactCandidate(row: {
  contact_name_id: string;
  full_name?: string | null;
  client_id?: string | null;
}): CallMatchCandidate {
  return {
    contactId: row.contact_name_id,
    clientId: row.client_id ?? null,
    contactName: row.full_name ?? null,
    source: 'contact_phone',
  };
}

export interface PhoneNormalizationAuditRow {
  contact_name_id: string;
  full_name: string | null;
  phone_number: string;
  normalized_phone_number: string | null;
}

/**
 * Normalization audit (Risks#3): contact numbers that will never match because
 * they do not normalize to a usable E.164 value. This is the safety net that
 * turns "telephony silently matches nothing" into a fixable list.
 */
export async function auditContactPhoneNormalization(params: {
  knex: any;
  tenantId: string;
  /** Flagged rows to return. */
  limit?: number;
  /** Ceiling on rows examined, so the audit cannot walk a huge tenant. */
  scanLimit?: number;
  defaultCountryCode?: string | null;
}): Promise<PhoneNormalizationAuditRow[]> {
  const limit = params.limit ?? 500;
  const scanLimit = params.scanLimit ?? 10000;
  const pageSize = 1000;
  const db = tenantDb(params.knex, params.tenantId);
  const flagged: PhoneNormalizationAuditRow[] = [];

  // Normalization is a JS predicate, so `limit` has to bound the flagged rows,
  // not the scan — limiting the query instead returns an arbitrary slice and
  // silently reports "nothing to fix".
  for (let scanned = 0; scanned < scanLimit && flagged.length < limit; scanned += pageSize) {
    const query = db.table('contact_phone_numbers as cpn');
    db.tenantJoin(query, 'contacts as c', 'cpn.contact_name_id', 'c.contact_name_id', { type: 'left' });
    const rows: PhoneNormalizationAuditRow[] = await query
      .select('cpn.contact_name_id', 'cpn.phone_number', 'cpn.normalized_phone_number', 'c.full_name')
      .orderBy('cpn.contact_name_id', 'asc')
      .limit(Math.min(pageSize, scanLimit - scanned))
      .offset(scanned);

    for (const row of rows) {
      if (normalizeToE164(row.phone_number, { defaultCountryCode: params.defaultCountryCode }) === null) {
        flagged.push(row);
        if (flagged.length >= limit) {
          break;
        }
      }
    }

    if (rows.length < pageSize) {
      break;
    }
  }

  return flagged;
}
