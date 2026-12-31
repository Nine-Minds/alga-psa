import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import {
  isAssetCheckoutError,
  validateAndResolveHolder,
  type CheckoutHolderRef,
} from '@alga-psa/shared/models/assetCheckoutModel';
import { ImportValidationError } from '@/lib/imports/errors';
import type { ParsedRecord } from '../../types/imports.types';

/**
 * Resolves the optional holder columns of an asset CSV row (holder_email,
 * holder_username, holder_location, expected_checkin_date) to an engine holder.
 *
 * Matching rules (all tenant-scoped, trimmed, case-insensitive):
 *  - holder_email: contact in the row's client by email; if none, an internal user by email.
 *  - holder_username: internal user by username.
 *  - holder_location: `client_locations` row (the table behind the `location` holder kind)
 *    of the row's client by `location_name`.
 *
 * Holder rules (active user, MSP staff, client match, ...) are NOT reimplemented: the
 * resolved holder is passed through the engine's `validateAndResolveHolder`, and any
 * `AssetCheckoutError` becomes a row error. The write itself is done by `checkOut`.
 */

export const HOLDER_FIELDS = ['holder_email', 'holder_username', 'holder_location'] as const;
type HolderField = (typeof HOLDER_FIELDS)[number];

export interface ResolvedImportHolder {
  holder: CheckoutHolderRef | null;
  expectedCheckinAt: string | null;
  displayName?: string | null;
}

export interface HolderResolution {
  resolved: ResolvedImportHolder | null;
  error: ImportValidationError | null;
}

const clean = (value: unknown): string => (typeof value === 'string' ? value.trim() : value == null ? '' : String(value).trim());

export class AssetHolderResolver {
  private readonly cache = new Map<string, Promise<CheckoutHolderRef | { error: string }>>();

  constructor(
    private readonly conn: Knex | Knex.Transaction,
    private readonly tenant: string,
  ) {}

  /**
   * @param mapped mapped (parsed) field values of the row
   * @param clientId client the asset will be created under
   */
  async resolve(
    record: Pick<ParsedRecord, 'rowNumber'>,
    mapped: Record<string, unknown>,
    clientId: string,
  ): Promise<HolderResolution> {
    const rowError = (field: string, value: unknown, message: string): HolderResolution => ({
      resolved: null,
      error: new ImportValidationError(record.rowNumber, field, value, message),
    });

    const filled = HOLDER_FIELDS.filter((field) => clean(mapped[field]) !== '');
    const dueRaw = mapped.expected_checkin_date;
    const due = typeof dueRaw === 'string' && dueRaw.trim() ? dueRaw.trim() : null;

    if (filled.length === 0) {
      if (due) {
        return rowError(
          'expected_checkin_date',
          dueRaw,
          'Expected Check-in Date requires a holder (Holder Email, Holder Username or Holder Location)',
        );
      }
      return { resolved: null, error: null };
    }

    if (filled.length > 1) {
      return rowError(
        filled[1],
        mapped[filled[1]],
        `Only one holder column may be filled per row (found: ${filled.join(', ')})`,
      );
    }

    const field = filled[0];
    const value = clean(mapped[field]);
    const lookup = await this.lookup(field, value, clientId);
    if ('error' in lookup) {
      return rowError(field, value, lookup.error);
    }

    try {
      const checked = await validateAndResolveHolder(
        this.conn,
        this.tenant,
        { ownership: 'client', clientId, itemKind: 'asset', itemId: '' },
        lookup,
      );
      return {
        resolved: { holder: lookup, expectedCheckinAt: due, displayName: checked.displayName },
        error: null,
      };
    } catch (error) {
      if (isAssetCheckoutError(error)) {
        return rowError(field, value, `Holder rejected: ${error.message}`);
      }
      throw error;
    }
  }

  private lookup(field: HolderField, value: string, clientId: string) {
    const key = `${field}::${clientId}::${value.toLowerCase()}`;
    let pending = this.cache.get(key);
    if (!pending) {
      pending = this.lookupUncached(field, value, clientId);
      this.cache.set(key, pending);
    }
    return pending;
  }

  private async lookupUncached(
    field: HolderField,
    value: string,
    clientId: string,
  ): Promise<CheckoutHolderRef | { error: string }> {
    const db = tenantDb(this.conn, this.tenant);
    const needle = value.toLowerCase();

    if (field === 'holder_email') {
      const contacts = await db
        .table('contacts')
        .where({ client_id: clientId })
        .whereRaw('lower(trim(email)) = ?', [needle])
        .limit(2)
        .select<{ contact_name_id: string }[]>('contact_name_id');
      if (contacts.length > 1) return { error: `Holder email "${value}" matches more than one contact` };
      if (contacts.length === 1) return { kind: 'contact', id: contacts[0].contact_name_id };

      const users = await db
        .table('users')
        .where({ user_type: 'internal' })
        .whereRaw('lower(trim(email)) = ?', [needle])
        .limit(2)
        .select<{ user_id: string }[]>('user_id');
      if (users.length > 1) return { error: `Holder email "${value}" matches more than one user` };
      if (users.length === 1) return { kind: 'user', id: users[0].user_id };
      return { error: `Holder email "${value}" does not match any contact of this client or internal user` };
    }

    if (field === 'holder_username') {
      const users = await db
        .table('users')
        .where({ user_type: 'internal' })
        .whereRaw('lower(trim(username)) = ?', [needle])
        .limit(2)
        .select<{ user_id: string }[]>('user_id');
      if (users.length > 1) return { error: `Holder username "${value}" matches more than one user` };
      if (users.length === 0) return { error: `Holder username "${value}" does not match any internal user` };
      return { kind: 'user', id: users[0].user_id };
    }

    const locations = await db
      .table('client_locations')
      .where({ client_id: clientId })
      .whereRaw('lower(trim(location_name)) = ?', [needle])
      .limit(2)
      .select<{ location_id: string }[]>('location_id');
    if (locations.length > 1) return { error: `Holder location "${value}" matches more than one location of this client` };
    if (locations.length === 0) return { error: `Holder location "${value}" does not match any location of this client` };
    return { kind: 'location', id: locations[0].location_id };
  }
}

