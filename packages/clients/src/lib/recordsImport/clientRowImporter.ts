import { authorizeRecordMutation, RecordMutationNotFoundError } from '@alga-psa/authorization/recordMutationAuthorization';
import { authorizeRecordCreate } from '@alga-psa/authorization/recordCreateAuthorization';
import { CLIENT_BILLING_WRITE_PERMISSION, billingColumnsPresent } from '@alga-psa/auth/lib/clientBillingProjection';
import { ClientSeatArrangementError, assertClientPatchKeepsSeatArrangement } from '@alga-psa/core/config/deletion';
import { registerAfterCommit, tenantDb } from '@alga-psa/db';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import { InvalidPaymentTermError, assertPaymentTermAssignment } from '@alga-psa/shared/billingClients/paymentTermValidation';
import { listPaymentTerms } from '@alga-psa/shared/billingClients/tenantPaymentTerms';
import { RecordsImportRowError, type RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';
import type { RecordsImportRowContext, RecordsImportRowImporter } from '@alga-psa/shared/lib/recordsImport/definition';
import { createClientWithDefaults, type CreateClientWithDefaultsData } from '@alga-psa/shared/models/clientCreation';
import { writeTagCell } from '@alga-psa/tags/lib/tagWriteCore';
import { resolveTenantDefaultCountry } from '@alga-psa/tenancy/lib/tenantDefaultCountry';
import type { IClient } from '@alga-psa/types';
import { CLIENT_CONTACT_FIELD_LIMITS, clientCoreFieldsSchema, normalizePhone, parseSubmittedFields } from '@alga-psa/validation';
import { buildClientArchivedPayload, buildClientCreatedPayload, buildClientUpdatedPayload } from '@alga-psa/workflow-streams';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { parseClientCsvBoolean } from '../clientCsvFields';
import { queueClientLocationCreated, queueClientLocationUpdated } from '../clientLocationEvents';
import { CLIENT_SINCE_FORMAT_MESSAGE, toClientSinceDate } from '../clientSince';
import { InvalidClientTypeError, normalizeClientType } from '../normalizeClientType';
import { createCountryFinder, type Country } from './countryCell';
import {
  TAGS_NOT_PERMITTED,
  TAGS_NOT_SAVED,
  createRowAccess,
  findClientsByName,
  isPermissionDenied,
  refuseRow,
  type RowAccess,
} from '@alga-psa/shared/lib/recordsImport/rowAccess';

type Row = Record<string, any>;

const message = (key: string, text: string, params?: RecordsImportMessage['params']): RecordsImportMessage => ({
  text,
  key: `msp/clients:clientsImportDialog.rows.${key}`,
  ...(params ? { params } : {}),
});

const fail = (key: string, text: string, params?: RecordsImportMessage['params']): never => {
  throw new RecordsImportRowError(message(key, text, params));
};

/** Tenant settings every row needs, read once per run. */
async function loadLookups(knex: Knex, tenant: string) {
  const db = tenantDb(knex, tenant);
  const [billingSettings, terms, countries, tenantCountry] = await Promise.all([
    db.table('default_billing_settings').first('default_currency_code'),
    listPaymentTerms(knex, tenant),
    db.table('countries').where({ is_active: true }).select('code', 'name') as Promise<Country[]>,
    resolveTenantDefaultCountry(knex, tenant),
  ]);
  const byCode = new Map(countries.map((country) => [country.code.toUpperCase(), country]));
  return {
    // Looked up once so new clients adopt the tenant's currency instead of the column's USD default.
    currencyCode: billingSettings?.default_currency_code || 'USD',
    terms,
    byCode,
    findCountry: createCountryFinder(countries),
    // A row that names no country adopts the tenant's own country, and only then US.
    fallbackCountry: (tenantCountry ? byCode.get(tenantCountry.code.toUpperCase()) : undefined) ?? byCode.get('US'),
  };
}

type Lookups = Awaited<ReturnType<typeof loadLookups>>;

function resolveCountry(row: Row, lookups: Lookups): Country {
  const code = String(row.country_code ?? '').trim();
  const name = String(row.country ?? '').trim();
  const country = (code ? lookups.byCode.get(code.toUpperCase()) : undefined)
    ?? (name ? lookups.findCountry(name) : undefined)
    ?? (!code && !name ? lookups.fallbackCountry : undefined);
  return country ?? fail('unknownCountry', `Unknown country: ${code || name}`, { value: code || name });
}

/** The structural schema answers in English only, so its refusals are named again here, with a key. */
function structuralProblem(field: string | undefined, value: unknown): RecordsImportMessage {
  const tooLong = (key: string, label: string, max: number) => (String(value ?? '').trim().length > max
    ? message(key, `${label} must be ${max} characters or less`, { max })
    : null);
  switch (field) {
    case 'client_name':
      return tooLong('nameTooLong', 'Client name', CLIENT_CONTACT_FIELD_LIMITS.clientName)
        ?? message('nameRequired', 'Client name is required');
    case 'url':
      return tooLong('websiteTooLong', 'Website URL', CLIENT_CONTACT_FIELD_LIMITS.url)
        ?? { text: 'Please enter a valid website URL (e.g., apple.com)', key: 'common:clients.validation.url.structural' };
    case 'email':
      return tooLong('emailTooLong', 'Email address', CLIENT_CONTACT_FIELD_LIMITS.email)
        ?? { text: 'Please enter a valid email address', key: 'common:clients.validation.email.structural' };
    case 'phone_no':
      return message('phoneInvalid', 'Please enter a valid phone number');
    default:
      return message('invalidData', 'This row contains a value that cannot be saved');
  }
}

/** The row with the values the database will store instead of the raw cells. */
function normalizeRow(payload: Row, country: Country): Row {
  const row = { ...payload };
  const phone = normalizePhone(row.phone_number, { defaultCountry: country.code, extension: row.phone_extension });
  if (phone.error === 'extensionInvalid') fail('extensionInvalid', 'Please enter a valid phone extension');
  if (phone.error) fail('phoneInvalid', 'Please enter a valid phone number');
  row.phone_number = phone.value;
  row.phone_extension = phone.extension;

  // The same structural rules as the server actions and the REST API.
  const submitted: Row = {
    client_name: row.client_name,
    url: row.website || row.url,
    email: row.email,
    phone_no: row.phone_number,
  };
  const structural = parseSubmittedFields(clientCoreFieldsSchema, submitted);
  if (!structural.success) {
    const [field] = Object.keys(structural.fieldErrors ?? {});
    throw new RecordsImportRowError(structuralProblem(field, submitted[field]));
  }
  const normalized = structural.data ?? {};
  row.client_name = normalized.client_name ?? row.client_name;
  if (normalized.url !== undefined) row.url = row.website = normalized.url;
  if (normalized.email !== undefined) row.email = normalized.email;
  if (normalized.phone_no !== undefined) row.phone_number = normalized.phone_no;
  return row;
}

const hasLocationData = (row: Row): boolean =>
  Boolean(row.email || row.phone_number || row.address_line1 || row.city || row.location_name);

const locationFields = (row: Row, country: Country) => ({
  location_name: row.location_name || 'Main Office',
  address_line1: row.address_line1 || '',
  address_line2: row.address_line2 || '',
  city: row.city || '',
  state_province: row.state_province || '',
  postal_code: row.postal_code || '',
  country_code: country.code,
  country_name: country.name,
  phone: row.phone_number || '',
  phone_extension: row.phone_extension || '',
  email: row.email || '',
});

async function insertDefaultLocation({ trx, tenant, user }: RecordsImportRowContext, clientId: string, row: Row, country: Country) {
  const now = new Date().toISOString();
  const [location] = await tenantDb(trx, tenant).table('client_locations').insert({
    location_id: randomUUID(),
    client_id: clientId,
    tenant,
    ...locationFields(row, country),
    is_default: true,
    is_billing_address: true,
    is_shipping_address: true,
    is_active: true,
    created_at: now,
    updated_at: now,
  }).returning('*');
  queueClientLocationCreated(trx, tenant, location, { actorUserId: user.user_id });
}

/**
 * A records import writes clients directly rather than through createClient/updateClient, so it reports its own
 * lifecycle events, once each and only after the row has committed.
 */
function queueClientEvents({ trx, tenant, user }: RecordsImportRowContext, after: IClient, before?: IClient, updatedFieldKeys: string[] = []) {
  const occurredAt = new Date().toISOString();
  const clientId = after.client_id;
  const ctx = { tenantId: tenant, occurredAt, actor: { actorType: 'USER' as const, actorUserId: user.user_id } };

  if (!before) {
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_CREATED',
      payload: buildClientCreatedPayload({
        clientId,
        clientName: after.client_name,
        createdByUserId: user.user_id,
        createdAt: occurredAt,
        status: after.is_inactive ? 'inactive' : 'active',
      }),
      ctx,
      idempotencyKey: `client_created:${clientId}`,
    }), `CLIENT_CREATED client=${clientId}`);
    return;
  }

  if (!before.is_inactive && after.is_inactive) {
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_ARCHIVED',
      payload: buildClientArchivedPayload({ clientId, archivedByUserId: user.user_id, archivedAt: occurredAt }),
      ctx,
      idempotencyKey: `client_archived:${clientId}:${occurredAt}`,
    }), `CLIENT_ARCHIVED client=${clientId}`);
  }
  const payload = buildClientUpdatedPayload({
    clientId, before: before as any, after: after as any, updatedFieldKeys, updatedAt: occurredAt,
  });
  if ((payload as { updatedFields?: string[] }).updatedFields?.length) {
    registerAfterCommit(trx, () => publishWorkflowEvent({
      eventType: 'CLIENT_UPDATED',
      payload,
      ctx,
      idempotencyKey: `client_updated:${clientId}:${occurredAt}`,
    }), `CLIENT_UPDATED client=${clientId}`);
  }
}

/** Billing columns this row sets. A blank cell sets nothing; `false` and 0 are what a new client has anyway. */
function writesBilling(row: Row, updating: boolean): boolean {
  return billingColumnsPresent(row).some((column) => {
    const value = row[column];
    return value !== null && value !== '' && (updating || Boolean(value));
  });
}

async function updateClient(context: RecordsImportRowContext, existing: IClient, row: Row, values: {
  country: Country; termId?: string; clientSince: string | null;
}): Promise<IClient> {
  const { trx, tenant, user } = context;
  // Only real clients columns: location data lives in client_locations. An unmapped column is absent from
  // the row and leaves the stored value alone.
  const update: Row = { updated_at: new Date().toISOString() };
  if (values.termId) update.payment_terms = values.termId;
  if (row.website !== undefined || row.url !== undefined) update.url = row.website || row.url || '';
  if (row.client_type !== undefined) update.client_type = normalizeClientType(row.client_type);
  if (row.is_inactive !== undefined) update.is_inactive = parseClientCsvBoolean(row.is_inactive);
  if (row.is_tax_exempt !== undefined) update.is_tax_exempt = parseClientCsvBoolean(row.is_tax_exempt);
  if (row.auto_invoice !== undefined) update.auto_invoice = parseClientCsvBoolean(row.auto_invoice);
  if (row.notes !== undefined) update.notes = row.notes || '';
  if (row.credit_limit !== undefined && row.credit_limit !== null && row.credit_limit !== '') {
    update.credit_limit = Number(row.credit_limit);
  }
  if (row.account_manager_id !== undefined) update.account_manager_id = row.account_manager_id || null;
  // Mapped but empty clears the date back to the created_at fallback.
  if (row.client_since !== undefined) update.client_since = values.clientSince;

  // LEVERAGE: pattern client-inactive-write — every clients.is_inactive write asks the seat arrangement guard in its transaction
  await assertClientPatchKeepsSeatArrangement(trx, tenant, existing.client_id, update);
  const db = tenantDb(trx, tenant);
  const [saved] = await db.table('clients').where({ client_id: existing.client_id }).update(update).returning('*');
  queueClientEvents(context, saved, existing, Object.keys(update));

  if (hasLocationData(row)) {
    const current = await db.table('client_locations').where({ client_id: existing.client_id, is_default: true }).first();
    if (current) {
      const [location] = await db.table('client_locations').where({ location_id: current.location_id })
        .update({ ...locationFields(row, values.country), updated_at: new Date().toISOString() }).returning('*');
      queueClientLocationUpdated(trx, tenant, current, location, { actorUserId: user.user_id });
    } else {
      await insertDefaultLocation(context, existing.client_id, row, values.country);
    }
  }
  return saved;
}

async function createClient(context: RecordsImportRowContext, row: Row, values: {
  country: Country; termId?: string; clientSince: string | null; currencyCode: string;
}): Promise<IClient> {
  const { trx, tenant, user } = context;
  const clientId = randomUUID();
  if (!(await authorizeRecordCreate(trx, {
    tenant, user, resourceType: 'client', record: { id: clientId, clientId },
  })).allowed) refuseRow();
  // Imported clients get the same defaults as a hand-created one, website and url in step included.
  const saved = await createClientWithDefaults(trx, tenant, {
    client_id: clientId,
    client_name: row.client_name,
    url: row.website || row.url || '',
    is_inactive: parseClientCsvBoolean(row.is_inactive),
    is_tax_exempt: parseClientCsvBoolean(row.is_tax_exempt),
    client_type: normalizeClientType(row.client_type),
    tenant,
    properties: { ...(row.properties ?? {}) },
    account_manager_id: row.account_manager_id || null,
    payment_terms: values.termId ?? '',
    billing_cycle: row.billing_cycle || 'monthly',
    credit_limit: row.credit_limit || 0,
    preferred_payment_method: row.preferred_payment_method || '',
    auto_invoice: parseClientCsvBoolean(row.auto_invoice),
    invoice_delivery_method: row.invoice_delivery_method || '',
    region_code: row.region_code || null,
    default_currency_code: row.default_currency_code || undefined,
    tax_id_number: row.tax_id_number || '',
    tax_exemption_certificate: row.tax_exemption_certificate || '',
    notes: row.notes || '',
    client_since: values.clientSince,
  } as CreateClientWithDefaultsData, { defaultCurrencyCode: values.currencyCode });
  queueClientEvents(context, saved);
  if (hasLocationData(row)) await insertDefaultLocation(context, saved.client_id, row, values.country);
  return saved;
}

/** The client this row is about. Hidden clients count as a match, and refuse the row. */
async function findExisting({ trx, tenant }: RecordsImportRowContext, access: RowAccess, name: string): Promise<IClient | undefined> {
  const matches = await findClientsByName(tenantDb(trx, tenant), name);
  // Asked before anything else is said about a match, with "update existing" on or off.
  for (const { client_id } of matches) await access.assertWritable('client', client_id, [client_id]);
  if (matches.length > 1) fail('nameAmbiguous', `Several clients are named ${name} with different capitals`, { name });
  return matches.length === 0
    ? undefined
    : tenantDb(trx, tenant).table('clients').where({ client_id: matches[0].client_id }).first<IClient>();
}

export async function createClientRowImporter(knex: Knex, tenant: string): Promise<RecordsImportRowImporter> {
  const lookups = await loadLookups(knex, tenant);

  return {
    async importRow(context, payload) {
      const { trx, user } = context;
      const updateExisting = context.existing === 'update';
      if (!payload.client_name) fail('nameRequired', 'Client name is required');
      const country = resolveCountry(payload, lookups);
      const row = normalizeRow(payload, country);
      const clientSince = toClientSinceDate(row.client_since);
      if (clientSince === undefined) return fail('clientSinceInvalid', CLIENT_SINCE_FORMAT_MESSAGE);

      const access = await createRowAccess(context);
      const existing = await findExisting(context, access, row.client_name);
      if (existing && !updateExisting) {
        return {
          outcome: 'skipped',
          message: message('alreadyExists', `Client with name ${existing.client_name} already exists`, { name: existing.client_name }),
        };
      }
      if (!await access.can('client', existing ? 'update' : 'create')) refuseRow();
      if (existing) {
        try {
          await authorizeRecordMutation(trx, {
            tenant, user, resourceType: 'client', action: 'update', recordId: existing.client_id,
          });
        } catch (error) {
          if (error instanceof RecordMutationNotFoundError) refuseRow();
          throw error;
        }
      }
      if (writesBilling(row, Boolean(existing))
        && !await access.can(CLIENT_BILLING_WRITE_PERMISSION.resource, CLIENT_BILLING_WRITE_PERMISSION.action)) {
        refuseRow();
      }

      const rawTerm = String(row.payment_terms ?? '').trim();
      const termKey = rawTerm.toLowerCase();
      let termId = lookups.terms.find((term) => term.id === termKey)?.id
        ?? lookups.terms.find((term) => term.name.toLowerCase() === termKey)?.id;
      if (termId) {
        // Locks the term for this row; one archived since the run started is ignored like an unknown one.
        try {
          await assertPaymentTermAssignment(trx, tenant, termId);
        } catch (error) {
          if (!(error instanceof InvalidPaymentTermError)) throw error;
          termId = undefined;
        }
      }
      const warnings: RecordsImportMessage[] = rawTerm && !termId
        ? [{
          text: `Ignored unknown payment term “${rawTerm}”.`,
          key: 'msp/clients:errors.billingProfile.ignoredPaymentTerm',
          params: { value: rawTerm },
        }]
        : [];

      const saved = existing
        ? await updateClient(context, existing, row, { country, termId, clientSince })
        : await createClient(context, row, { country, termId, clientSince, currencyCode: lookups.currencyCode });

      if (typeof row.tags === 'string' && row.tags.trim()) {
        // Tagging a client takes client:update on screen, for a new client too.
        if (!await access.can('client', 'update')) throw new RecordsImportRowError(TAGS_NOT_PERMITTED);
        try {
          const target = { tenant, user, entityId: saved.client_id, entityType: 'client' as const };
          if (!await writeTagCell(trx, target, row.tags, 'add')) warnings.push(TAGS_NOT_SAVED);
        } catch (error) {
          if (isPermissionDenied(error)) throw new RecordsImportRowError(TAGS_NOT_PERMITTED);
          throw error;
        }
      }

      return {
        outcome: existing ? 'updated' : 'created',
        message: existing ? message('updated', 'Client updated') : message('created', 'Client created'),
        warnings,
        recordId: saved.client_id,
      };
    },

    describeError(error) {
      if (error instanceof RecordsImportRowError) return error.detail;
      if (error instanceof InvalidPaymentTermError) {
        return { text: error.message, key: 'msp/clients:errors.billingProfile.invalidPaymentTerms' };
      }
      if (error instanceof ClientSeatArrangementError) return { text: error.message, key: error.i18nKey };
      if (error instanceof InvalidClientTypeError) {
        return message('clientTypeInvalid', "Client type must be 'company' or 'individual'");
      }
      const { code, constraint } = (error ?? {}) as { code?: string; constraint?: string };
      // Another session created the client between the lookup and the insert.
      if (code === '23505' && constraint?.includes('client_name')) return message('nameTaken', 'This client name is already in use');
      // A value the column cannot hold. The database's own text would quote the SQL, so it is only logged.
      if (code?.startsWith('22') || code?.startsWith('23')) return message('invalidData', 'This row contains a value that cannot be saved');
      return null;
    },
  };
}
