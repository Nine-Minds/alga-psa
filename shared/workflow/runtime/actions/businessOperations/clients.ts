import { resolveWorkflowTags, workflowRequiredTagSchema, workflowTagSchema, type WorkflowTagValue } from '../workflowTagValues';
import { paymentTermAssignmentSchema, storedPaymentTermSchema } from '../../../../billingClients/paymentTermRules';
import { lockTenantBilling } from '../../../../billingClients/billingMutationLock';
import {
  normalizeBillingCurrencyCode,
  syncSystemManagedDefaultContractCurrency,
  SystemManagedDefaultContractCurrencyConflictError,
} from '../../../../billingClients/defaultContract';
import { INVOICE_COPY_RECIPIENTS_TABLE } from '../../../../billingClients/invoiceCopyRecipients';
import { assertPaymentTermAssignment } from '../../../../billingClients/paymentTermValidation';
import { deactivateClientScopedChecklistTemplates } from '../../../../lib/ticketChecklists/clientDeletion';
import { deactivateClientScopedTicketTemplates } from '../../../../lib/ticketTemplates/clientDeletion';
import { z } from 'zod';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { isEnterprise } from '@alga-psa/core';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { assertClientPatchKeepsSeatArrangement, ClientSeatArrangementError } from '@alga-psa/core/config/deletion';
import { gateClientBillingOnCreate } from '@alga-psa/authorization/clientBillingColumns';
import { tenantDb } from '@alga-psa/db';
import { releaseSeatTicketOnMove } from '@alga-psa/db';
import {
  createClientWithDefaults,
  type CreateClientWithDefaultsData,
} from '../../../../models/clientCreation';
import { getActionRegistryV2 } from '../../registries/actionRegistry';
import { withWorkflowPicker, withWorkflowNotFoundPolicy } from '@alga-psa/event-schemas';
import { ClientModel } from '../../../../models/clientModel';
import { findValidClientDefaultContactId } from '../../../../models/clientDefaultContact';
import { findClientDefaultContactGroup, setClientDefaultContactGroup } from '../../../../models/clientDefaultContactGroup';
import { isContactGroupMembershipError } from '../../../../models/contactGroupMembership';
import {
  buildClientArchivedPayload,
  buildClientCreatedPayload,
  buildClientLocationCreatedPayload,
  buildClientLocationUpdatedPayload,
  buildClientUpdatedPayload,
} from '../../../streams/domainEventBuilders/clientEventBuilders';
import type { BuiltWorkflowPayload, WorkflowCatalogEventType } from '@alga-psa/event-schemas';
import { buildContactArchivedPayload } from '../../../streams/domainEventBuilders/contactEventBuilders';
import { buildInteractionLoggedPayload, buildNoteCreatedPayload } from '../../../streams/domainEventBuilders/crmInteractionNoteEventBuilders';
import { applyTicketPatch, TICKET_ACTIVITY_ACTOR, TICKET_ACTIVITY_SOURCE } from '../../../../lib/ticketActivity';
import {
  prepareTicketContactGroupPatch,
  type TicketContactGroupState,
} from '../../../../lib/tickets/ticketContactGroup';
import { prepareTicketContactPatch } from '../../../../models/ticketContactOwnership';
import {
  uuidSchema,
  isoDateTimeSchema,
  actionProvidedKey,
  withTenantTransaction,
  requirePermission,
  hasPermissionByUserId,
  writeRunAudit,
  throwActionError,
  validateInteractionTypeId,
  rethrowAsStandardError,
  parseJsonMaybe,
  normalizePhoneDigits,
  buildNormalizedPhoneMatchCondition,
  phoneMatchModes,
  type PhoneMatchMode,
  type TenantTxContext,
} from './shared';

const CLIENT_TABLE_ALLOWED_FIELDS = new Set([
  'client_name',
  'client_type',
  'url',
  'billing_email',
  'notes',
  'client_since',
  'properties',
  'default_currency_code',
  'parent_client_id',
  'contract_line_id',
  'is_default',
  'is_inactive',
  'region_code',
  'tax_id_number',
  'is_tax_exempt',
  'tax_exemption_certificate',
  'payment_terms',
  'preferred_payment_method',
  'auto_invoice',
  'invoice_delivery_method',
  'billing_cycle',
  'timezone',
  'account_manager_id',
  'billing_contact_id',
]);

const LOCATION_TABLE_ALLOWED_FIELDS = new Set([
  'location_name',
  'address_line1',
  'address_line2',
  'city',
  'state_province',
  'postal_code',
  'country_code',
  'country_name',
  'phone',
  'email',
  'is_default',
  'is_billing_address',
  'is_shipping_address',
  'is_active',
]);

const clientSummarySchema = z.object({
  client_id: withWorkflowPicker(uuidSchema, 'Client', 'client'),
  client_name: z.string().describe('Client name'),
  client_type: z.string().nullable().optional().describe('Client type'),
  url: z.string().nullable().describe('Website'),
  billing_email: z.string().nullable().optional().describe('Billing email address'),
  is_inactive: z.boolean().describe('Is inactive'),
  properties: z.record(z.string(), z.unknown()).nullable().describe('Custom properties'),
  updated_at: isoDateTimeSchema.optional().describe('Last updated at'),
});

const contactSummarySchema = z.object({
  contact_name_id: withWorkflowPicker(uuidSchema, 'Contact', 'contact'),
  full_name: z.string().nullable().describe('Full name'),
  email: z.string().nullable().describe('Email address'),
  phone: z.string().nullable().describe('Phone number'),
  client_id: withWorkflowPicker(uuidSchema.nullable(), 'Client', 'client'),
});

const contactGroupSummarySchema = z.object({
  group_id: withWorkflowPicker(uuidSchema, 'Contact group', 'contact-group'),
  name: z.string().describe('Group name'),
});

const matchedLocationSchema = z.object({
  location_id: uuidSchema,
  location_name: z.string().nullable(),
  phone: z.string().nullable(),
});

const tagResultSchema = z.object({
  tag_id: uuidSchema,
  tag_text: z.string(),
  mapping_id: uuidSchema.optional(),
});

const nullableUuidSchema = z.union([uuidSchema, z.null()]);

type ClientRow = Record<string, any> & { client_id: string };

type ContractRow = { contract_id: string };
type ClientContractAssignmentRow = { client_contract_id: string; contract_id: string };

const clientCreateInputSchema = z.object({
  client_name: z.string().min(1),
  client_type: z.enum(['company', 'individual']).optional(),
  url: z.string().url().optional(),
  phone_no: z.string().optional(),
  email: z.string().email().optional(),
  address: z.string().optional(),
  address_2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  zip: z.string().optional(),
  country: z.string().optional(),
  payment_terms: paymentTermAssignmentSchema,
  default_currency_code: z.string().optional(),
  notes: z.string().optional(),
  client_since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'client_since must be a YYYY-MM-DD date').optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  parent_client_id: withWorkflowPicker(nullableUuidSchema.optional(), 'Parent client id', 'client'),
  contract_line_id: nullableUuidSchema.optional(),
  is_default: z.boolean().optional(),
  tags: z.array(workflowTagSchema).optional(),
  idempotency_key: z.string().optional().describe('Optional external idempotency key'),
});

const clientUpdatePatchSchema = z
  .object({
    client_name: z.string().min(1).optional(),
    client_type: z.enum(['company', 'individual']).nullable().optional(),
    url: z.string().url().nullable().optional(),
    phone_no: z.string().nullable().optional(),
    email: z.string().email().nullable().optional(),
    address: z.string().nullable().optional(),
    address_2: z.string().nullable().optional(),
    city: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    zip: z.string().nullable().optional(),
    country: z.string().nullable().optional(),
    payment_terms: storedPaymentTermSchema,
    default_currency_code: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
    client_since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'client_since must be a YYYY-MM-DD date').nullable().optional(),
    properties: z.record(z.string(), z.unknown()).nullable().optional(),
    parent_client_id: withWorkflowPicker(nullableUuidSchema.optional(), 'Parent client id', 'client'),
    contract_line_id: nullableUuidSchema.optional(),
    is_default: z.boolean().nullable().optional(),
    is_inactive: z.boolean().optional(),
  })
  .superRefine((value, refinementCtx) => {
    const keys = Object.keys(value);
    if (keys.length === 0) {
      refinementCtx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'patch must include at least one editable field',
      });
      return;
    }

    const hasDefinedValue = keys.some((key) => (value as Record<string, unknown>)[key] !== undefined);
    if (!hasDefinedValue) {
      refinementCtx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'patch must include at least one defined value',
      });
    }
  });

const normalizeTagText = (value: string): string => value.trim();

const uniqueNormalizedTags = (tags: string[] | undefined): string[] => {
  if (!Array.isArray(tags)) return [];
  const seen = new Set<string>();
  const out: string[] = [];

  for (const value of tags) {
    const normalized = normalizeTagText(String(value));
    if (!normalized) continue;
    const lower = normalized.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(normalized);
  }

  return out;
};

const generateTagColors = (text: string): { backgroundColor: string; textColor: string } => {
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = text.charCodeAt(i) + ((hash << 5) - hash);
  }

  const hue = Math.abs(hash) % 360;
  const saturation = 70;
  const lightness = 85;

  const hslToHex = (h: number, s: number, l: number): string => {
    const normalizedLightness = l / 100;
    const a = (s * Math.min(normalizedLightness, 1 - normalizedLightness)) / 100;
    const f = (n: number) => {
      const k = (n + h / 30) % 12;
      const color = normalizedLightness - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
      return Math.round(255 * color)
        .toString(16)
        .padStart(2, '0');
    };

    return `#${f(0)}${f(8)}${f(4)}`.toUpperCase();
  };

  return {
    backgroundColor: hslToHex(hue, saturation, lightness),
    textColor: '#2C3E50',
  };
};

const parseClientProperties = (value: unknown): Record<string, unknown> | null => {
  const parsed = parseJsonMaybe(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
};

const clientToSummary = (row: Record<string, unknown>) =>
  clientSummarySchema.parse({
    client_id: row.client_id,
    client_name: row.client_name,
    client_type: (row.client_type as string | null | undefined) ?? null,
    url: (row.url as string | null | undefined) ?? null,
    billing_email: (row.billing_email as string | null | undefined) ?? null,
    is_inactive: Boolean(row.is_inactive),
    properties: parseClientProperties(row.properties),
    updated_at:
      typeof row.updated_at === 'string'
        ? row.updated_at
        : row.updated_at instanceof Date
          ? row.updated_at.toISOString()
          : undefined,
  });

async function ensureClientExists(ctx: any, tx: TenantTxContext, clientId: string): Promise<ClientRow> {
  const client = await tenantScopedTable(tx, 'clients').where('client_id', clientId).first();
  if (!client) {
    throwActionError(ctx, {
      category: 'ActionError',
      code: 'NOT_FOUND',
      message: 'Client not found',
      details: { client_id: clientId },
    });
  }
  return client as ClientRow;
}

/** Refuses a client patch that would make a client with a live seat arrangement inactive. */
async function refuseStrandingSeatArrangement(
  ctx: any, tx: TenantTxContext, clientId: string, patch: { is_inactive?: unknown },
): Promise<void> {
  try {
    await assertClientPatchKeepsSeatArrangement(tx.trx, tx.tenantId, clientId, patch);
  } catch (error) {
    if (!(error instanceof ClientSeatArrangementError)) throw error;
    throwActionError(ctx, {
      category: 'ValidationError',
      code: 'VALIDATION_ERROR',
      message: error.message,
      details: { client_id: clientId, reason: error.code },
    });
  }
}

async function ensureTicketExists(ctx: any, tx: TenantTxContext, ticketId: string): Promise<Record<string, any>> {
  const ticket = await tenantScopedTable(tx, 'tickets').where('ticket_id', ticketId).first();
  if (!ticket) {
    throwActionError(ctx, {
      category: 'ActionError',
      code: 'NOT_FOUND',
      message: 'Ticket not found',
      details: { ticket_id: ticketId },
    });
  }
  return ticket;
}

async function getTableColumns(tx: TenantTxContext, tableName: string): Promise<Set<string>> {
  const rows = await tx.trx('information_schema.columns')
    .select('column_name')
    .where({ table_schema: 'public', table_name: tableName });

  return new Set(rows.map((row: { column_name: string }) => row.column_name));
}

function tenantScopedTable(tx: TenantTxContext, table: string): Knex.QueryBuilder {
  return tenantDb(tx.trx, tx.tenantId).table(table);
}

function tenantScopedTableForTenant(trx: Knex.Transaction, tenant: string, table: string): Knex.QueryBuilder {
  return tenantDb(trx, tenant).table(table);
}

function pickExistingFields(
  data: Record<string, unknown>,
  availableColumns: Set<string>,
  allowedFields: Set<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(data)) {
    if (!allowedFields.has(key)) continue;
    if (!availableColumns.has(key)) continue;
    if (value === undefined) continue;
    out[key] = value;
  }

  return out;
}

async function deactivateClientUsersForClient(tx: TenantTxContext, clientId: string): Promise<void> {
  const contacts = await tenantScopedTable(tx, 'contacts')
    .where('client_id', clientId)
    .select('contact_name_id', 'is_inactive');

  await tenantScopedTable(tx, 'contacts').where('client_id', clientId).update({ is_inactive: true });

  // The contacts really change state, so each one that was active reports contact.deactivated
  // (same best-effort in-transaction contract as the other events in this file).
  const archivedAt = new Date().toISOString();
  for (const row of contacts as Array<{ contact_name_id: string; is_inactive?: boolean | null }>) {
    if (row.is_inactive) continue;
    await publishWorkflowDomainEvent({
      eventType: 'CONTACT_ARCHIVED',
      payload: buildContactArchivedPayload({
        contactId: row.contact_name_id,
        clientId,
        archivedByUserId: tx.actorUserId,
        archivedAt,
      }),
      tenantId: tx.tenantId,
      occurredAt: archivedAt,
      actorUserId: tx.actorUserId,
      idempotencyKey: `contact_archived:${row.contact_name_id}:${archivedAt}`,
    });
  }

  const contactIds = contacts
    .map((row: { contact_name_id?: string | null }) => row.contact_name_id)
    .filter((value: string | null | undefined): value is string => Boolean(value));

  if (contactIds.length > 0) {
    await tenantScopedTable(tx, 'users')
      .where('user_type', 'client')
      .whereIn('contact_id', contactIds)
      .update({ is_inactive: true });
  }
}

// LEVERAGE: pattern client-location-event-publish — shared cannot import @alga-psa/clients, so the
// workflow business operations re-state the location publish that models/clientLocation.ts owns for
// the UI/REST/applier paths. Unlike those (after-commit), this runs inside the action transaction,
// matching publishWorkflowDomainEvent's existing best-effort contract for client events here.
async function publishLocationCreated(
  tx: TenantTxContext,
  location: { location_id: string; client_id: string; is_default?: boolean | null }
): Promise<void> {
  const occurredAt = new Date().toISOString();
  await publishWorkflowDomainEvent({
    eventType: 'CLIENT_LOCATION_CREATED',
    payload: buildClientLocationCreatedPayload({
      locationId: location.location_id,
      clientId: location.client_id,
      isDefault: Boolean(location.is_default),
      createdByUserId: tx.actorUserId,
      createdAt: occurredAt,
    }),
    tenantId: tx.tenantId,
    occurredAt,
    actorUserId: tx.actorUserId,
    idempotencyKey: `client_location_created:${location.location_id}`,
  });
}

async function publishLocationUpdated(
  tx: TenantTxContext,
  before: Record<string, unknown> & { location_id: string; client_id: string },
  after: Record<string, unknown>
): Promise<void> {
  const occurredAt = new Date().toISOString();
  const payload = buildClientLocationUpdatedPayload({
    locationId: before.location_id,
    clientId: before.client_id,
    before,
    after,
    updatedByUserId: tx.actorUserId,
    updatedAt: occurredAt,
  });
  if (!((payload as { updatedFields?: string[] }).updatedFields ?? []).length) return;
  await publishWorkflowDomainEvent({
    eventType: 'CLIENT_LOCATION_UPDATED',
    payload,
    tenantId: tx.tenantId,
    occurredAt,
    actorUserId: tx.actorUserId,
    idempotencyKey: `client_location_updated:${before.location_id}:${occurredAt}`,
  });
}

async function upsertDefaultClientLocation(
  tx: TenantTxContext,
  clientId: string,
  input: {
    address?: string | null;
    address_2?: string | null;
    city?: string | null;
    state?: string | null;
    zip?: string | null;
    country?: string | null;
    email?: string | null;
    phone_no?: string | null;
  },
  options: { createIfMissing: boolean }
): Promise<void> {
  const locationColumns = await getTableColumns(tx, 'client_locations');

  const locationPatch = pickExistingFields(
    {
      address_line1: input.address,
      address_line2: input.address_2,
      city: input.city,
      state_province: input.state,
      postal_code: input.zip,
      country_name: input.country,
      email: input.email,
      phone: input.phone_no,
      is_default: true,
      is_billing_address: true,
      is_shipping_address: true,
      is_active: true,
      updated_at: new Date().toISOString(),
    },
    locationColumns,
    new Set([...LOCATION_TABLE_ALLOWED_FIELDS, 'updated_at'])
  );

  const hasAnyValue =
    input.address !== undefined ||
    input.address_2 !== undefined ||
    input.city !== undefined ||
    input.state !== undefined ||
    input.zip !== undefined ||
    input.country !== undefined ||
    input.email !== undefined ||
    input.phone_no !== undefined;

  if (!hasAnyValue) return;

  let location = await tenantScopedTable(tx, 'client_locations')
    .where({ client_id: clientId, is_default: true })
    .first();

  if (!location) {
    if (!options.createIfMissing) {
      return;
    }

    const insertRow = pickExistingFields(
      {
        location_id: uuidv4(),
        tenant: tx.tenantId,
        client_id: clientId,
        location_name: 'Main Office',
        address_line1: input.address ?? '',
        address_line2: input.address_2 ?? null,
        city: input.city ?? '',
        state_province: input.state ?? null,
        postal_code: input.zip ?? null,
        country_code: input.country ? String(input.country).slice(0, 2).toUpperCase() : 'US',
        country_name: input.country ?? 'United States',
        phone: input.phone_no ?? null,
        email: input.email ?? null,
        is_default: true,
        is_billing_address: true,
        is_shipping_address: true,
        is_active: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      locationColumns,
      new Set([...LOCATION_TABLE_ALLOWED_FIELDS, 'location_id', 'tenant', 'client_id', 'created_at', 'updated_at'])
    );

    if (Object.keys(insertRow).length > 0) {
      await tenantScopedTable(tx, 'client_locations').insert(insertRow);
      await publishLocationCreated(tx, {
        location_id: insertRow.location_id as string,
        client_id: clientId,
        is_default: true,
      });
    }
    return;
  }

  if (Object.keys(locationPatch).length > 0) {
    await tenantScopedTable(tx, 'client_locations')
      .where({ client_id: clientId, location_id: location.location_id })
      .update(locationPatch);
    await publishLocationUpdated(tx, location as any, { ...location, ...locationPatch });
  }
}

async function ensureClientTagMappings(
  tx: TenantTxContext,
  clientId: string,
  tags: WorkflowTagValue[]
): Promise<{
  added: Array<z.infer<typeof tagResultSchema>>;
  existing: Array<z.infer<typeof tagResultSchema>>;
}> {
  const selected = await resolveWorkflowTags(tx.trx, tx.tenantId, 'client', tags, true);
  const normalizedTags = uniqueNormalizedTags(selected.texts);
  if (normalizedTags.length === 0 && selected.definitions.length === 0) {
    return { added: [], existing: [] };
  }

  const added: Array<z.infer<typeof tagResultSchema>> = [];
  const existing: Array<z.infer<typeof tagResultSchema>> = [];
  const tagDefinitionColumns = await getTableColumns(tx, 'tag_definitions');
  const tagMappingColumns = await getTableColumns(tx, 'tag_mappings');

  const definitions = [...selected.definitions];
  for (const tagText of normalizedTags) {
    const { backgroundColor, textColor } = generateTagColors(tagText);

    const definitionRow = pickExistingFields(
      {
        tenant: tx.tenantId,
        tag_id: uuidv4(),
        tag_text: tagText,
        tagged_type: 'client',
        background_color: backgroundColor,
        text_color: textColor,
        created_by: tx.actorUserId,
        created_at: new Date().toISOString(),
      },
      tagDefinitionColumns,
      new Set([
        'tenant',
        'tag_id',
        'tag_text',
        'tagged_type',
        'background_color',
        'text_color',
        'created_by',
        'created_at',
      ])
    );

    await tenantScopedTable(tx, 'tag_definitions')
      .insert(definitionRow)
      .onConflict(['tenant', 'tag_text', 'tagged_type'])
      .ignore();

    const definition = await tenantScopedTable(tx, 'tag_definitions')
      .where({
        tag_text: tagText,
        tagged_type: 'client',
      })
      .first();

    if (!definition?.tag_id) throw new Error('Failed to resolve tag definition');
    definitions.push(definition);
  }

  const mappedIds = new Set<string>();
  for (const definition of definitions) {
    if (mappedIds.has(definition.tag_id)) continue;
    mappedIds.add(definition.tag_id);
    const mappingId = uuidv4();
    const mappingRow = pickExistingFields(
      {
        tenant: tx.tenantId,
        mapping_id: mappingId,
        tag_id: definition.tag_id,
        tagged_id: clientId,
        tagged_type: 'client',
        created_by: tx.actorUserId,
        created_at: new Date().toISOString(),
      },
      tagMappingColumns,
      new Set(['tenant', 'mapping_id', 'tag_id', 'tagged_id', 'tagged_type', 'created_by', 'created_at'])
    );

    const insertedMappings = await tenantScopedTable(tx, 'tag_mappings')
      .insert(mappingRow)
      .onConflict(['tenant', 'tag_id', 'tagged_id'])
      .ignore()
      .returning('mapping_id');

    if (insertedMappings.length > 0) {
      added.push(
        tagResultSchema.parse({
          tag_id: definition.tag_id,
          tag_text: definition.tag_text,
          mapping_id: typeof mappingRow.mapping_id === 'string' ? mappingRow.mapping_id : undefined,
        })
      );
      continue;
    }

    const mapping = await tenantScopedTable(tx, 'tag_mappings')
      .where({
        tag_id: definition.tag_id,
        tagged_id: clientId,
        tagged_type: 'client',
      })
      .first();

    existing.push(
      tagResultSchema.parse({
        tag_id: definition.tag_id,
        tag_text: definition.tag_text,
        mapping_id: typeof mapping?.mapping_id === 'string' ? mapping.mapping_id : undefined,
      })
    );
  }

  return { added, existing };
}

async function deleteFromTenantTableIfExists(
  trx: Knex.Transaction,
  tenant: string,
  tableName: string,
  where: Record<string, unknown>
): Promise<void> {
  const exists = await trx.schema.hasTable(tableName);
  if (!exists) return;
  await tenantScopedTableForTenant(trx, tenant, tableName).where(where).delete();
}

async function getExistingPublicTables(
  trx: Knex.Transaction,
  tableNames: string[]
): Promise<Set<string>> {
  const rows = await trx('information_schema.tables')
    .select('table_name')
    .where({ table_schema: 'public' })
    .whereIn('table_name', tableNames);

  return new Set((rows as Array<{ table_name: string }>).map((row) => row.table_name));
}

async function cleanupDefaultContractsForDeletedClient(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<void> {
  const existingTables = await getExistingPublicTables(trx, ['contracts', 'client_contracts', 'invoice_charges']);
  if (!existingTables.has('contracts') || !existingTables.has('client_contracts')) {
    return;
  }

  const defaultContracts = await tenantScopedTableForTenant(trx, tenant, 'contracts')
    .where({
      owner_client_id: clientId,
      is_system_managed_default: true,
    })
    .select('contract_id') as ContractRow[];

  const assignmentsForClient = await tenantScopedTableForTenant(trx, tenant, 'client_contracts')
    .where('client_id', clientId)
    .select('client_contract_id', 'contract_id') as ClientContractAssignmentRow[];

  const assignmentsById = new Map<string, string>();
  for (const assignment of assignmentsForClient) {
    assignmentsById.set(assignment.client_contract_id, assignment.contract_id);
  }

  const invoicedDefaultContractIds = new Set<string>();
  if (assignmentsById.size > 0 && existingTables.has('invoice_charges')) {
    const invoiceRows = await tenantScopedTableForTenant(trx, tenant, 'invoice_charges')
      .whereIn('client_contract_id', [...assignmentsById.keys()])
      .distinct('client_contract_id') as Array<{ client_contract_id: string }>;
    for (const row of invoiceRows) {
      const contractId = assignmentsById.get(row.client_contract_id);
      if (contractId) {
        invoicedDefaultContractIds.add(contractId);
      }
    }
  }

  await tenantScopedTableForTenant(trx, tenant, 'client_contracts')
    .where('client_id', clientId)
    .delete();

  for (const contract of defaultContracts) {
    const countRow = await tenantScopedTableForTenant(trx, tenant, 'client_contracts')
      .where('contract_id', contract.contract_id)
      .count<{ count?: string }>('client_contract_id as count')
      .first();
    const assignmentCount = Number(countRow?.count ?? 0);
    if (assignmentCount > 0) {
      continue;
    }

    if (invoicedDefaultContractIds.has(contract.contract_id)) {
      await tenantScopedTableForTenant(trx, tenant, 'contracts')
        .where('contract_id', contract.contract_id)
        .update({
          status: 'archived',
          is_active: false,
          updated_at: trx.fn.now(),
        });
    } else {
      await tenantScopedTableForTenant(trx, tenant, 'contracts')
        .where('contract_id', contract.contract_id)
        .delete();
    }
  }
}

async function cleanupClientDeleteArtifacts(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<void> {
  await cleanupDefaultContractsForDeletedClient(trx, tenant, clientId);
  await deactivateClientScopedChecklistTemplates(trx, tenant, clientId);
  await deactivateClientScopedTicketTemplates(trx, tenant, clientId);
  await deleteFromTenantTableIfExists(trx, tenant, 'client_billing_settings', { client_id: clientId });
  await deleteFromTenantTableIfExists(trx, tenant, 'client_billing_cycles', { client_id: clientId });
  await deleteFromTenantTableIfExists(trx, tenant, 'client_tax_settings', { client_id: clientId });
  await deleteFromTenantTableIfExists(trx, tenant, 'client_tax_rates', { client_id: clientId });
  await deleteFromTenantTableIfExists(trx, tenant, 'client_locations', { client_id: clientId });
  // RMM organisations stay mapped to nothing; the client's maintenance windows
  // go with it. Neither foreign key acts on its own on Citus.
  await tenantScopedTableForTenant(trx, tenant, 'rmm_organization_mappings')
    .where('client_id', clientId)
    .update({ client_id: null, billing_profile_id: null, updated_at: new Date().toISOString() });
  await deleteFromTenantTableIfExists(trx, tenant, 'rmm_maintenance_windows', { client_id: clientId });
  await deleteFromTenantTableIfExists(trx, tenant, INVOICE_COPY_RECIPIENTS_TABLE, { client_id: clientId });
  // After every table that references a profile, before the client itself.
  await deleteFromTenantTableIfExists(trx, tenant, 'client_billing_profiles', { client_id: clientId });
  await deleteFromTenantTableIfExists(trx, tenant, 'client_payment_customers', { client_id: clientId });
  await deleteFromTenantTableIfExists(trx, tenant, 'tag_mappings', {
    tagged_type: 'client',
    tagged_id: clientId,
  });
}

async function cleanupClientNotesDocument(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string
): Promise<void> {
  const clientRecord = await tenantScopedTableForTenant(trx, tenant, 'clients')
    .where('client_id', clientId)
    .select('notes_document_id')
    .first();

  if (!clientRecord?.notes_document_id) {
    return;
  }

  await deleteFromTenantTableIfExists(trx, tenant, 'document_block_content', {
    document_id: clientRecord.notes_document_id,
  });
  await deleteFromTenantTableIfExists(trx, tenant, 'document_associations', {
    document_id: clientRecord.notes_document_id,
  });
  await deleteFromTenantTableIfExists(trx, tenant, 'documents', {
    document_id: clientRecord.notes_document_id,
  });
}

async function cleanupEntraReferencesBeforeClientDelete(
  trx: Knex.Transaction,
  tenantId: string,
  clientId: string
): Promise<void> {
  if (!isEnterprise) {
    return;
  }

  const tableNames = [
    'entra_sync_run_tenants',
    'entra_contact_links',
    'entra_contact_reconciliation_queue',
    'entra_client_tenant_mappings',
  ];
  const existingTables = await getExistingPublicTables(trx, tableNames);
  if (existingTables.size === 0) {
    return;
  }

  const now = trx.fn.now();

  if (existingTables.has('entra_sync_run_tenants')) {
    await tenantScopedTableForTenant(trx, tenantId, 'entra_sync_run_tenants')
      .where('client_id', clientId)
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_contact_links')) {
    await tenantScopedTableForTenant(trx, tenantId, 'entra_contact_links')
      .where('client_id', clientId)
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_contact_reconciliation_queue')) {
    await tenantScopedTableForTenant(trx, tenantId, 'entra_contact_reconciliation_queue')
      .where('client_id', clientId)
      .update({ client_id: null, updated_at: now });
  }

  if (existingTables.has('entra_client_tenant_mappings')) {
    const activeMappings = await tenantScopedTableForTenant(trx, tenantId, 'entra_client_tenant_mappings')
      .where({
        client_id: clientId,
        is_active: true,
      })
      .select('managed_tenant_id') as Array<{ managed_tenant_id: string }>;

    if (activeMappings.length > 0) {
      await tenantScopedTableForTenant(trx, tenantId, 'entra_client_tenant_mappings')
        .where({
          client_id: clientId,
          is_active: true,
        })
        .update({
          is_active: false,
          updated_at: now,
        });

      const unmappedRows = activeMappings.map((mapping) => ({
        tenant: tenantId,
        managed_tenant_id: mapping.managed_tenant_id,
        client_id: null,
        mapping_state: 'unmapped',
        confidence_score: null,
        is_active: true,
        decided_by: null,
        decided_at: now,
        created_at: now,
        updated_at: now,
      }));

      await tenantScopedTableForTenant(trx, tenantId, 'entra_client_tenant_mappings').insert(unmappedRows);
    }

    await tenantScopedTableForTenant(trx, tenantId, 'entra_client_tenant_mappings')
      .where('client_id', clientId)
      .update({ client_id: null, updated_at: now });
  }
}

async function getDefaultInteractionStatusId(ctx: any, tx: TenantTxContext): Promise<string> {
  const status = await tenantScopedTable(tx, 'statuses')
    .where({
      status_type: 'interaction',
      is_default: true,
    })
    .first();

  if (!status?.status_id) {
    throwActionError(ctx, {
      category: 'ActionError',
      code: 'INTERNAL_ERROR',
      message: 'No default interaction status found',
    });
  }

  return status.status_id;
}

async function appendClientNoteBlock(
  tx: TenantTxContext,
  client: Record<string, any>,
  body: string
): Promise<{ document_id: string; created_document: boolean; updated_at: string }> {
  const nowIso = new Date().toISOString();
  const contentBlock = {
    type: 'paragraph',
    content: [{ type: 'text', text: body }],
  };

  if (client.notes_document_id) {
    const existing = await tenantScopedTable(tx, 'document_block_content')
      .where('document_id', client.notes_document_id)
      .first();

    const existingBlocks = Array.isArray(existing?.block_data)
      ? existing.block_data
      : typeof existing?.block_data === 'string'
        ? (() => {
            try {
              return JSON.parse(existing.block_data);
            } catch {
              return [];
            }
          })()
        : [];

    const nextBlocks = [...(Array.isArray(existingBlocks) ? existingBlocks : []), contentBlock];

    if (existing) {
      await tenantScopedTable(tx, 'document_block_content')
        .where('document_id', client.notes_document_id)
        .update({ block_data: JSON.stringify(nextBlocks), updated_at: nowIso });
    } else {
      await tenantScopedTable(tx, 'document_block_content').insert({
        content_id: uuidv4(),
        tenant: tx.tenantId,
        document_id: client.notes_document_id,
        block_data: JSON.stringify(nextBlocks),
        created_at: nowIso,
        updated_at: nowIso,
      });
    }

    await tenantScopedTable(tx, 'documents')
      .where('document_id', client.notes_document_id)
      .update({ updated_at: nowIso, edited_by: tx.actorUserId });

    return {
      document_id: client.notes_document_id,
      created_document: false,
      updated_at: nowIso,
    };
  }

  const documentId = uuidv4();
  const documentType = await tenantScopedTable(tx, 'document_types')
    .orderBy('type_name', 'asc')
    .first();

  const documentInsert: Record<string, unknown> = {
    tenant: tx.tenantId,
    document_id: documentId,
    document_name: `${client.client_name ?? 'Client'} Notes`,
    created_by: tx.actorUserId,
    user_id: tx.actorUserId,
    updated_at: nowIso,
    entered_at: nowIso,
  };

  const documentColumns = await getTableColumns(tx, 'documents');
  if (documentColumns.has('type_id')) {
    documentInsert.type_id = documentType?.type_id ?? null;
  }
  if (documentColumns.has('shared_type_id')) {
    documentInsert.shared_type_id = null;
  }

  await tenantScopedTable(tx, 'documents').insert(documentInsert);

  await tenantScopedTable(tx, 'document_block_content').insert({
    content_id: uuidv4(),
    tenant: tx.tenantId,
    document_id: documentId,
    block_data: JSON.stringify([contentBlock]),
    created_at: nowIso,
    updated_at: nowIso,
  });

  await tenantScopedTable(tx, 'document_associations')
    .insert({
      association_id: uuidv4(),
      tenant: tx.tenantId,
      document_id: documentId,
      entity_id: client.client_id,
      entity_type: 'client',
      created_at: nowIso,
    })
    .onConflict(['tenant', 'document_id', 'entity_id', 'entity_type'])
    .ignore();

  await tenantScopedTable(tx, 'clients')
    .where('client_id', client.client_id)
    .update({ notes_document_id: documentId, updated_at: nowIso });

  return {
    document_id: documentId,
    created_document: true,
    updated_at: nowIso,
  };
}

const maybeWorkflowActor = (userId: string): { actorType: 'USER'; actorUserId: string } =>
  ({ actorType: 'USER', actorUserId: userId });

async function publishWorkflowDomainEvent<T extends WorkflowCatalogEventType>(params: {
  eventType: T;
  payload: BuiltWorkflowPayload<T>;
  tenantId: string;
  occurredAt: string;
  actorUserId: string;
  idempotencyKey: string;
}): Promise<void> {
  try {
    const publishers = await import('@alga-psa/event-bus/publishers');
    await publishers.publishWorkflowEvent({
      eventType: params.eventType,
      payload: params.payload,
      ctx: {
        tenantId: params.tenantId,
        occurredAt: params.occurredAt,
        actor: maybeWorkflowActor(params.actorUserId),
      },
      idempotencyKey: params.idempotencyKey,
    });
  } catch {
    // Best-effort publication; action persistence/audit remains source of truth.
  }
}

// CLIENT_DELETED has no catalog entry (no payload schema), so it goes through the non-catalog publisher.
async function publishNonCatalogDomainEvent(params: {
  eventType: 'CLIENT_DELETED';
  payload: Record<string, unknown>;
  tenantId: string;
  occurredAt: string;
  actorUserId: string;
  idempotencyKey: string;
}): Promise<void> {
  try {
    const publishers = await import('@alga-psa/event-bus/publishers');
    await publishers.publishNonCatalogWorkflowEvent({
      eventType: params.eventType,
      payload: params.payload,
      ctx: {
        tenantId: params.tenantId,
        occurredAt: params.occurredAt,
        actor: maybeWorkflowActor(params.actorUserId),
      },
      idempotencyKey: params.idempotencyKey,
    });
  } catch {
    // Best-effort publication; action persistence/audit remains source of truth.
  }
}

/** billing:update for the run's actor, without failing the step when it is missing. */
function publisherCanWriteBilling(tx: TenantTxContext): Promise<boolean> {
  return hasPermissionByUserId(tx.trx, tx.tenantId, tx.actorUserId, 'billing', 'update');
}

export function registerClientActions(): void {
  const registry = getActionRegistryV2();

  // ---------------------------------------------------------------------------
  // A09 — clients.find
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.find',
    version: 1,
    inputSchema: z
      .object({
        client_id: withWorkflowPicker(uuidSchema.optional(), 'Client id', 'client'),
        name: z.string().optional().describe('Exact client name (case-insensitive)'),
        external_ref: z.string().optional().describe('External reference (stored in clients.properties.external_ref)'),
        phone: z.string().optional().describe('Phone number (normalized digits match against client locations)'),
        phone_match: z
          .enum(phoneMatchModes)
          .default('exact')
          .describe('Phone matching mode. last7/last10 can match multiple client locations; branch on matched_count.'),
        include_primary_contact: z.boolean().default(false)
          .describe("Return the client's default contact (null when none is set or it is inactive)"),
        include_default_contact_group: z.boolean().default(false)
          .describe("Return the client's default contact group for new tickets (null when none is set)"),
        on_not_found: withWorkflowNotFoundPolicy(z.enum(['return_null', 'error']).default('return_null'), 'What to do when nothing is found'),
      })
      .refine((val) => Boolean(val.client_id || val.name || val.external_ref || val.phone), {
        message: 'client_id, name, external_ref, or phone required',
      })
      .refine((val) => !val.external_ref || /^[A-Za-z0-9._:-]+$/.test(String(val.external_ref)), { message: 'external_ref has invalid format' }),
    outputSchema: z.object({
      client: clientSummarySchema.nullable(),
      primary_contact: contactSummarySchema.nullable(),
      default_contact_group: contactGroupSummarySchema.nullable(),
      matched_location: matchedLocationSchema.nullable().optional(),
      matched_count: z.number().int().nonnegative().optional(),
    }),
    sideEffectful: false,
    idempotency: { mode: 'engineProvided' },
    ui: { label: 'Find Client', category: 'Business Operations', description: 'Find a client by id, name, external ref, or location phone' },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'read' });

        const startedAt = Date.now();
        let client: any = null;
        let matchedBy: 'client_id' | 'name' | 'external_ref' | 'phone' | null = null;
        let matchedLocation: z.infer<typeof matchedLocationSchema> | null = null;
        let matchedCount = 0;
        if (input.client_id) {
          client = await ClientModel.getClientById(input.client_id, tx.tenantId, tx.trx);
          matchedBy = 'client_id';
        } else if (input.name) {
          const name = String(input.name).trim();
          client = await tenantScopedTable(tx, 'clients')
            .andWhereRaw('lower(client_name) = ?', [name.toLowerCase()])
            .first();
          matchedBy = 'name';
        } else if (input.external_ref) {
          client = await tenantScopedTable(tx, 'clients')
            .andWhereRaw(`(properties->>'external_ref') = ?`, [input.external_ref])
            .first();
          matchedBy = 'external_ref';
        } else if (input.phone) {
          const digits = normalizePhoneDigits(input.phone);
          const phoneMatch = (input.phone_match ?? 'exact') as PhoneMatchMode;
          const requiredDigits = phoneMatch === 'last7' ? 7 : phoneMatch === 'last10' ? 10 : 1;
          if (digits.length < requiredDigits) {
            throwActionError(ctx, {
              category: 'ValidationError',
              code: 'VALIDATION_ERROR',
              message: 'phone is invalid',
            });
          }

          matchedBy = 'phone';
          const phoneCondition = buildNormalizedPhoneMatchCondition('cl.phone', digits, phoneMatch);
          const db = tenantDb(tx.trx, tx.tenantId);
          const phoneMatches = tenantScopedTable(tx, 'client_locations as cl');
          db.tenantJoin(phoneMatches, 'clients as c', 'c.client_id', 'cl.client_id', {
            rootTenantColumn: 'cl.tenant',
          });

          const rows = await phoneMatches
            .select(
              'c.*',
              'cl.location_id as matched_location_id',
              'cl.location_name as matched_location_name',
              'cl.phone as matched_location_phone'
            )
            .where('cl.is_active', true)
            .andWhereRaw(phoneCondition.sql, phoneCondition.bindings)
            .orderBy('cl.is_default', 'desc')
            .orderBy('cl.location_id', 'asc');

          // Ambiguity means multiple CLIENTS matched — one client listing the
          // same number on several locations is still a unique resolution.
          matchedCount = new Set(rows.map((r: any) => String(r.client_id))).size;
          const row = rows[0] ?? null;
          if (row) {
            client = row;
            matchedLocation = matchedLocationSchema.parse({
              location_id: row.matched_location_id,
              location_name: row.matched_location_name ?? null,
              phone: row.matched_location_phone ?? null,
            });
          }
        }

        if (!client) {
          if (input.on_not_found === 'error') {
            throwActionError(ctx, {
              category: 'ActionError',
              code: 'NOT_FOUND',
              message: 'Client not found',
              details: { matched_by: matchedBy },
            });
          }
          return matchedBy === 'phone'
            ? { client: null, primary_contact: null, default_contact_group: null, matched_location: null, matched_count: matchedCount }
            : { client: null, primary_contact: null, default_contact_group: null };
        }

        const parsedClient = clientToSummary(client);

        let primaryContact: any = null;
        if (input.include_primary_contact) {
          const defaultContactId = await findValidClientDefaultContactId(tx.trx, tx.tenantId, client.client_id);
          if (defaultContactId) {
            primaryContact = await tenantScopedTable(tx, 'contacts')
              .where('contact_name_id', defaultContactId)
              .first();
          }
        }
        const defaultContactGroup = input.include_default_contact_group
          ? await findClientDefaultContactGroup(tx.trx, tx.tenantId, client.client_id)
          : null;

        const parsedPrimaryContact = primaryContact
          ? contactSummarySchema.parse({
              contact_name_id: primaryContact.contact_name_id,
              full_name: primaryContact.full_name ?? null,
              email: primaryContact.email ?? null,
              phone: primaryContact.phone ?? null,
              client_id: primaryContact.client_id ?? null,
            })
          : null;

        ctx.logger?.info('workflow_action:clients.find', {
          duration_ms: Date.now() - startedAt,
          matched_by: matchedBy,
          include_primary_contact: input.include_primary_contact,
          include_default_contact_group: input.include_default_contact_group,
          matched_count: matchedBy === 'phone' ? matchedCount : undefined,
        });

        return matchedBy === 'phone'
          ? {
              client: parsedClient,
              primary_contact: parsedPrimaryContact,
              default_contact_group: defaultContactGroup,
              matched_location: matchedLocation,
              matched_count: matchedCount,
            }
          : { client: parsedClient, primary_contact: parsedPrimaryContact, default_contact_group: defaultContactGroup };
      }),
  });

  // ---------------------------------------------------------------------------
  // A10 — clients.search
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.search',
    version: 1,
    inputSchema: z.object({
      query: z.string().min(1).describe('Search query'),
      filters: z
        .object({
          include_inactive: z.boolean().optional(),
          tags: z.array(workflowTagSchema).optional(),
          sort_by: z.enum(['name', 'updated_at']).optional(),
          sort_order: z.enum(['asc', 'desc']).optional(),
        })
        .optional(),
      page: z.number().int().positive().default(1),
      page_size: z.number().int().positive().max(100).default(25),
    }),
    outputSchema: z.object({
      clients: z.array(clientSummarySchema),
      first_client: clientSummarySchema.nullable(),
      page: z.number().int(),
      page_size: z.number().int(),
      total: z.number().int(),
    }),
    sideEffectful: false,
    idempotency: { mode: 'engineProvided' },
    ui: { label: 'Search Clients', category: 'Business Operations', description: 'Search clients by name' },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'read' });

        const startedAt = Date.now();
        const minQueryLen = Number(process.env.WORKFLOW_CLIENT_SEARCH_MIN_QUERY_LEN ?? 2);
        const rawQuery = String(input.query ?? '').trim();
        if (rawQuery.length < minQueryLen) {
          throwActionError(ctx, {
            category: 'ValidationError',
            code: 'VALIDATION_ERROR',
            message: `query must be at least ${minQueryLen} characters`,
          });
        }
        const escaped = rawQuery.replace(/[%_\\]/g, (m) => `\\${m}`);
        const pattern = `%${escaped}%`;

        const page = input.page ?? 1;
        const pageSize = input.page_size ?? 25;
        const offset = (page - 1) * pageSize;
        const filters = input.filters ?? {};

        let base = tenantScopedTable(tx, 'clients');
        if (!filters.include_inactive) {
          base = base.where(function onlyActive() {
            this.where('is_inactive', false).orWhereNull('is_inactive');
          });
        }

        base = base.andWhereRaw('clients.client_name ILIKE ? ESCAPE ?', [pattern, '\\']);

        if (filters.tags?.length) {
          const db = tenantDb(tx.trx, tx.tenantId);
          db.tenantJoin(base, 'tag_mappings as tm', 'tm.tagged_id', 'clients.client_id');
          db.tenantJoin(base, 'tag_definitions as td', 'td.tag_id', 'tm.tag_id');
          const selection = await resolveWorkflowTags(tx.trx, tx.tenantId, 'client', filters.tags);
          base = base.where('tm.tagged_type', 'client').where('td.tagged_type', 'client').where((query) => {
            query.whereIn('td.tag_text', selection.texts)
              .orWhereIn('td.tag_id', selection.definitions.map((tag) => tag.tag_id));
          });
        }

        const countRow = await base.clone().clearSelect().clearOrder().countDistinct({ count: 'clients.client_id' }).first();
        const total = parseInt(String((countRow as any)?.count ?? 0), 10);
        const sortBy = filters.sort_by ?? 'name';
        const sortOrder = filters.sort_order ?? 'asc';
        const clients = await base
          .clone()
          .clearSelect()
          .select('clients.*')
          .orderBy(sortBy === 'updated_at' ? 'clients.updated_at' : 'clients.client_name', sortOrder)
          .orderBy('clients.client_id', 'asc')
          .limit(pageSize)
          .offset(offset);

        const parsedClients = clients.map((row: any) => clientToSummary(row));

        ctx.logger?.info('workflow_action:clients.search', {
          duration_ms: Date.now() - startedAt,
          query_len: rawQuery.length,
          filters: {
            include_inactive: Boolean(filters.include_inactive),
            tags_count: Array.isArray(filters.tags) ? filters.tags.length : 0,
            sort_by: sortBy,
            sort_order: sortOrder,
          },
          result_count: parsedClients.length,
          page,
          page_size: pageSize,
          total,
        });

        return { clients: parsedClients, first_client: parsedClients[0] ?? null, page, page_size: pageSize, total };
      }),
  });

  // ---------------------------------------------------------------------------
  // A11 — clients.create
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.create',
    version: 1,
    inputSchema: clientCreateInputSchema,
    outputSchema: z.object({
      client: clientSummarySchema,
      tags: z.array(tagResultSchema),
      warnings: z.array(z.string()).optional(),
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: {
      label: 'Create Client',
      category: 'Business Operations',
      description: 'Create a client and optionally attach initial tags',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'create' });

        if (input.parent_client_id) {
          await ensureClientExists(ctx, tx, input.parent_client_id);
        }

        const clientColumns = await getTableColumns(tx, 'clients');
        const createdId = uuidv4();
        const createRow = pickExistingFields(
          {
            client_id: createdId,
            client_name: input.client_name,
            client_type: input.client_type ?? 'company',
            url: input.url ?? null,
            billing_email: input.email ?? null,
            notes: input.notes ?? null,
            payment_terms: input.payment_terms,
            client_since: input.client_since ?? null,
            properties: input.properties ?? null,
            // Left null so the creation seam resolves the tenant's configured
            // default (default_billing_settings) instead of the column's 'USD'.
            default_currency_code: input.default_currency_code ?? null,
            parent_client_id: input.parent_client_id ?? null,
            contract_line_id: input.contract_line_id ?? null,
            is_default: input.is_default ?? false,
            is_inactive: false,
          },
          clientColumns,
          new Set([...CLIENT_TABLE_ALLOWED_FIELDS, 'client_id'])
        );
        // The step does not fail without billing:update: `email` always fills billing_email.
        const gated = await gateClientBillingOnCreate(createRow, () => publisherCanWriteBilling(tx));
        try {
          // The shared seam owns the row plus its prerequisites: default billing
          // profile, gated default contract, default tax, tenant currency.
          await createClientWithDefaults(
            tx.trx,
            tx.tenantId,
            gated.data as CreateClientWithDefaultsData
          );
        } catch (error) {
          rethrowAsStandardError(ctx, error);
        }

        const directPatch = pickExistingFields(
          {
            default_currency_code: input.default_currency_code,
            parent_client_id: input.parent_client_id,
            contract_line_id: input.contract_line_id,
            is_default: input.is_default,
            updated_at: new Date().toISOString(),
          },
          clientColumns,
          new Set([...CLIENT_TABLE_ALLOWED_FIELDS, 'updated_at'])
        );

        if (Object.keys(directPatch).length > 0) {
          await tenantScopedTable(tx, 'clients')
            .where('client_id', createdId)
            .update(directPatch);
        }

        await upsertDefaultClientLocation(
          tx,
          createdId,
          {
            address: input.address,
            address_2: input.address_2,
            city: input.city,
            state: input.state,
            zip: input.zip,
            country: input.country,
            email: input.email,
            phone_no: input.phone_no,
          },
          { createIfMissing: true }
        );

        const tagResult = await ensureClientTagMappings(tx, createdId, input.tags ?? []);

        const after = await ensureClientExists(ctx, tx, createdId);

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.create',
          changedData: { client_id: createdId, client_name: after.client_name },
          details: { action_id: 'clients.create', action_version: 1, client_id: createdId },
        });

        await publishWorkflowDomainEvent({
          eventType: 'CLIENT_CREATED',
          payload: buildClientCreatedPayload({
            clientId: after.client_id,
            clientName: after.client_name,
            createdByUserId: tx.actorUserId,
            createdAt: (after.created_at as string | undefined) ?? new Date().toISOString(),
            status: Boolean(after.is_inactive) ? 'inactive' : 'active',
          }),
          tenantId: tx.tenantId,
          occurredAt: (after.created_at as string | undefined) ?? new Date().toISOString(),
          actorUserId: tx.actorUserId,
          idempotencyKey: `client_created:${after.client_id}`,
        });

        return {
          client: clientToSummary(after),
          tags: [...tagResult.added, ...tagResult.existing],
          ...(gated.refused.length > 0
            ? {
                warnings: [
                  `The client was created with default billing settings. The workflow publisher does not have permission to set: ${gated.refused.join(', ')}.`,
                ],
              }
            : {}),
        };
      }),
  });

  // ---------------------------------------------------------------------------
  // A12 — clients.update
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.update',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      patch: clientUpdatePatchSchema,
    }),
    outputSchema: z.object({
      client_before: clientSummarySchema,
      client_after: clientSummarySchema,
      changed_fields: z.array(z.string()),
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Edit Client',
      category: 'Business Operations',
      description: 'Update editable fields on an existing client',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'update' });

        const before = await ensureClientExists(ctx, tx, input.client_id);

        const patch = input.patch;
        const changedFields: string[] = [];

        const hasPropertiesPatch = Object.prototype.hasOwnProperty.call(patch, 'properties');
        const clientPatchSource: Record<string, unknown> = {
          client_name: patch.client_name,
          client_type: patch.client_type,
          url: patch.url,
          billing_email: patch.email,
          notes: patch.notes,
          payment_terms: patch.payment_terms,
          client_since: patch.client_since,
          default_currency_code: patch.default_currency_code,
          parent_client_id: patch.parent_client_id,
          contract_line_id: patch.contract_line_id,
          is_default: patch.is_default,
          is_inactive: patch.is_inactive,
          updated_at: new Date().toISOString(),
        };

        if (hasPropertiesPatch) {
          const nextProperties = patch.properties === null
            ? null
            : { ...(parseClientProperties(before.properties) ?? {}), ...(patch.properties as Record<string, unknown>) };
          clientPatchSource.properties = nextProperties ? JSON.stringify(nextProperties) : null;
        }

        const clientColumns = await getTableColumns(tx, 'clients');
        const clientPatch = pickExistingFields(
          clientPatchSource,
          clientColumns,
          new Set([...CLIENT_TABLE_ALLOWED_FIELDS, 'updated_at'])
        );

        if (Object.prototype.hasOwnProperty.call(clientPatch, 'default_currency_code')) {
          const rawCurrency = clientPatch.default_currency_code;
          if (typeof rawCurrency === 'string' && rawCurrency.trim().length > 0) {
            clientPatch.default_currency_code = normalizeBillingCurrencyCode(rawCurrency);
          } else {
            delete clientPatch.default_currency_code;
          }
        }

        for (const key of Object.keys(clientPatch)) {
          if (key !== 'updated_at') changedFields.push(key);
        }

        // The billing columns this action can write. Asked only when one of them would actually change,
        // so automations that leave billing alone do not need billing:update.
        const changesBilling = (['billing_email', 'payment_terms'] as const).some(
          (column) => column in clientPatch && (clientPatch[column] || null) !== (before[column] || null)
        );
        if (changesBilling) {
          await requirePermission(ctx, tx, { resource: 'billing', action: 'update' });
        }

        if (Object.keys(clientPatch).length > 0) {
          // LEVERAGE: pattern client-inactive-write — every clients.is_inactive write asks the seat arrangement guard in its transaction
          await assertPaymentTermAssignment(tx.trx, tx.tenantId, clientPatch.payment_terms, before.payment_terms);
          await refuseStrandingSeatArrangement(ctx, tx, input.client_id, clientPatch);

          const previousCurrencyCode = normalizeBillingCurrencyCode(before.default_currency_code);
          const nextCurrencyCode = typeof clientPatch.default_currency_code === 'string'
            ? clientPatch.default_currency_code
            : previousCurrencyCode;
          if (nextCurrencyCode !== previousCurrencyCode) {
            try {
              await syncSystemManagedDefaultContractCurrency(tx.trx, {
                tenant: tx.tenantId,
                clientId: input.client_id,
                targetCurrencyCode: nextCurrencyCode,
                onBlocked: 'throw',
              });
            } catch (error) {
              if (error instanceof SystemManagedDefaultContractCurrencyConflictError) {
                throwActionError(ctx, {
                  category: 'ValidationError',
                  code: 'CONFLICT',
                  message: error.message,
                  details: {
                    client_id: input.client_id,
                    reason: error.reason,
                    target_currency_code: error.targetCurrencyCode,
                  },
                });
              }
              throw error;
            }
          }

          try {
            await tenantScopedTable(tx, 'clients')
              .where('client_id', input.client_id)
              .update(clientPatch);
          } catch (error) {
            rethrowAsStandardError(ctx, error);
          }
        }

        await upsertDefaultClientLocation(
          tx,
          input.client_id,
          {
            address: patch.address,
            address_2: patch.address_2,
            city: patch.city,
            state: patch.state,
            zip: patch.zip,
            country: patch.country,
            email: patch.email,
            phone_no: patch.phone_no,
          },
          { createIfMissing: false }
        );

        if (patch.is_inactive === true) {
          await deactivateClientUsersForClient(tx, input.client_id);
          if (!changedFields.includes('is_inactive')) {
            changedFields.push('is_inactive');
          }
        }

        const after = await ensureClientExists(ctx, tx, input.client_id);

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.update',
          changedData: { client_id: input.client_id, changed_fields: changedFields },
          details: { action_id: 'clients.update', action_version: 1, client_id: input.client_id },
        });

        const updatedPayload = buildClientUpdatedPayload({
          clientId: input.client_id,
          before,
          after,
          updatedFieldKeys: changedFields,
          updatedAt: (after.updated_at as string | undefined) ?? new Date().toISOString(),
        });
        const updatedFields = (updatedPayload as { updatedFields?: string[] }).updatedFields ?? [];
        if (updatedFields.length > 0) {
          await publishWorkflowDomainEvent({
            eventType: 'CLIENT_UPDATED',
            payload: updatedPayload,
            tenantId: tx.tenantId,
            occurredAt: (after.updated_at as string | undefined) ?? new Date().toISOString(),
            actorUserId: tx.actorUserId,
            idempotencyKey: `client_updated:${input.client_id}:${(after.updated_at as string | undefined) ?? new Date().toISOString()}`,
          });
        }

        return {
          client_before: clientToSummary(before),
          client_after: clientToSummary(after),
          changed_fields: changedFields,
        };
      }),
  });

  // ---------------------------------------------------------------------------
  // A13 — clients.archive
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.archive',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
    }),
    outputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      archived: z.boolean(),
      previous_is_inactive: z.boolean(),
      current_is_inactive: z.boolean(),
      archived_at: isoDateTimeSchema.nullable(),
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Archive Client',
      category: 'Business Operations',
      description: 'Set a client inactive with idempotent semantics',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'update' });

        const before = await ensureClientExists(ctx, tx, input.client_id);
        const previousInactive = Boolean(before.is_inactive);

        let archivedAt: string | null = null;
        if (!previousInactive) {
          archivedAt = new Date().toISOString();
          // LEVERAGE: pattern client-inactive-write — every clients.is_inactive write asks the seat arrangement guard in its transaction
          await refuseStrandingSeatArrangement(ctx, tx, input.client_id, { is_inactive: true });
          await tenantScopedTable(tx, 'clients')
            .where('client_id', input.client_id)
            .update({ is_inactive: true, updated_at: archivedAt });
          await deactivateClientUsersForClient(tx, input.client_id);
        }

        const after = await ensureClientExists(ctx, tx, input.client_id);

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.archive',
          changedData: {
            client_id: input.client_id,
            previous_is_inactive: previousInactive,
            current_is_inactive: Boolean(after.is_inactive),
          },
          details: { action_id: 'clients.archive', action_version: 1, client_id: input.client_id },
        });

        if (!previousInactive && archivedAt) {
          await publishWorkflowDomainEvent({
            eventType: 'CLIENT_ARCHIVED',
            payload: buildClientArchivedPayload({
              clientId: input.client_id,
              archivedByUserId: tx.actorUserId,
              archivedAt,
            }),
            tenantId: tx.tenantId,
            occurredAt: archivedAt,
            actorUserId: tx.actorUserId,
            idempotencyKey: `client_archived:${input.client_id}:${archivedAt}`,
          });
        }

        return {
          client_id: input.client_id,
          archived: !previousInactive,
          previous_is_inactive: previousInactive,
          current_is_inactive: Boolean(after.is_inactive),
          archived_at: archivedAt,
        };
      }),
  });

  // ---------------------------------------------------------------------------
  // A14 — clients.delete
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.delete',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      confirm: z.boolean().refine((value) => value === true, { message: 'confirm must be true to delete a client' }),
      on_not_found: withWorkflowNotFoundPolicy(z.enum(['error', 'return_false']).default('error'), 'What to do when nothing is found'),
    }),
    outputSchema: z.object({
      deleted: z.boolean(),
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Delete Client',
      category: 'Business Operations',
      description: 'Hard-delete a client with dependency validation guardrails',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'delete' });

        // Deletion locks the client row, and billing writers lock billing first.
        await lockTenantBilling(tx.trx, tx.tenantId);
        const client = await tenantScopedTable(tx, 'clients')
          .where('client_id', input.client_id)
          .select('client_id')
          .first();

        if (!client) {
          if (input.on_not_found === 'return_false') {
            return { deleted: false, client_id: input.client_id };
          }
          throwActionError(ctx, {
            category: 'ActionError',
            code: 'NOT_FOUND',
            message: 'Client not found',
            details: { client_id: input.client_id },
          });
        }

        const defaultClient = await tenantScopedTable(tx, 'tenant_companies')
          .where({ client_id: input.client_id, is_default: true })
          .first();

        if (defaultClient) {
          throwActionError(ctx, {
            category: 'ValidationError',
            code: 'VALIDATION_ERROR',
            message:
              'Cannot delete the default client. Please set another client as default in General settings first.',
          });
        }

        const result = await deleteEntityWithValidation(
          'client',
          input.client_id,
          tx.trx,
          tx.tenantId,
          async (trx: Knex.Transaction, tenantId: string) => {
            await cleanupClientDeleteArtifacts(trx, tenantId, input.client_id);
            await cleanupClientNotesDocument(trx, tenantId, input.client_id);
            await cleanupEntraReferencesBeforeClientDelete(trx, tenantId, input.client_id);

            await tenantScopedTableForTenant(trx, tenantId, 'clients').where('client_id', input.client_id).delete();
          }
        );

        if (!result?.deleted) {
          throwActionError(ctx, {
            category: 'ActionError',
            code: 'CONFLICT',
            message: result?.message ?? 'Unable to delete client due to dependencies',
            details: {
              dependencies: result?.dependencies ?? [],
              alternatives: result?.alternatives ?? [],
            },
          });
        }

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.delete',
          changedData: { client_id: input.client_id, deleted: true },
          details: { action_id: 'clients.delete', action_version: 1, client_id: input.client_id },
        });

        const deletedAt = new Date().toISOString();
        await publishNonCatalogDomainEvent({
          eventType: 'CLIENT_DELETED',
          payload: { clientId: input.client_id, deletedByUserId: tx.actorUserId, deletedAt },
          tenantId: tx.tenantId,
          occurredAt: deletedAt,
          actorUserId: tx.actorUserId,
          idempotencyKey: `client_deleted:${input.client_id}:${deletedAt}`,
        });

        return { deleted: true, client_id: input.client_id };
      }),
  });

  // ---------------------------------------------------------------------------
  // A15 — clients.duplicate
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.duplicate',
    version: 1,
    inputSchema: z.object({
      source_client_id: withWorkflowPicker(uuidSchema, 'Source client id', 'client'),
      client_name: z.string().min(1).describe('Name for the duplicated client'),
      copy_tags: z.boolean().default(true),
      copy_locations: z.boolean().default(false),
      idempotency_key: z.string().optional().describe('Optional external idempotency key'),
    }),
    outputSchema: z.object({
      source_client: clientSummarySchema,
      duplicate_client: clientSummarySchema,
      copied_tags: z.number().int(),
      copied_locations: z.number().int(),
      warnings: z.array(z.string()).optional(),
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: {
      label: 'Duplicate Client',
      category: 'Business Operations',
      description: 'Create a new client from a source profile with safe copy options',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'read' });
        await requirePermission(ctx, tx, { resource: 'client', action: 'create' });

        const source = await ensureClientExists(ctx, tx, input.source_client_id);

        const nowIso = new Date().toISOString();
        const duplicateId = uuidv4();
        const clientColumns = await getTableColumns(tx, 'clients');

        const duplicateRow = pickExistingFields(
          {
            client_id: duplicateId,
            client_name: input.client_name,
            client_type: source.client_type ?? null,
            url: source.url ?? null,
            billing_email: source.billing_email ?? null,
            notes: source.notes ?? null,
            properties: source.properties ?? null,
            default_currency_code: source.default_currency_code ?? null,
            parent_client_id: source.parent_client_id ?? null,
            is_default: false,
            is_inactive: false,
            region_code: source.region_code ?? null,
            tax_id_number: source.tax_id_number ?? null,
            is_tax_exempt: source.is_tax_exempt ?? false,
            tax_exemption_certificate: source.tax_exemption_certificate ?? null,
            payment_terms: source.payment_terms ?? null,
            preferred_payment_method: source.preferred_payment_method ?? null,
            auto_invoice: source.auto_invoice ?? false,
            invoice_delivery_method: source.invoice_delivery_method ?? null,
            billing_cycle: source.billing_cycle ?? null,
            timezone: source.timezone ?? null,
            account_manager_id: source.account_manager_id ?? null,
            notes_document_id: null,
          },
          clientColumns,
          new Set([...CLIENT_TABLE_ALLOWED_FIELDS, 'client_id', 'notes_document_id'])
        );

        const gated = await gateClientBillingOnCreate(duplicateRow, () => publisherCanWriteBilling(tx));
        try {
          // A duplicate is a new client, so it earns the same prerequisites as
          // one created from scratch rather than only the source's columns.
          await createClientWithDefaults(
            tx.trx,
            tx.tenantId,
            gated.data as CreateClientWithDefaultsData,
            { inheritIfPaymentTermUnavailable: true }
          );
        } catch (error) {
          rethrowAsStandardError(ctx, error);
        }

        await publishWorkflowDomainEvent({
          eventType: 'CLIENT_CREATED',
          payload: buildClientCreatedPayload({
            clientId: duplicateId,
            clientName: input.client_name,
            createdByUserId: tx.actorUserId,
            createdAt: nowIso,
            status: Boolean(duplicateRow.is_inactive) ? 'inactive' : 'active',
          }),
          tenantId: tx.tenantId,
          occurredAt: nowIso,
          actorUserId: tx.actorUserId,
          idempotencyKey: `client_created:${duplicateId}`,
        });

        let copiedTags = 0;
        if (input.copy_tags) {
          const db = tenantDb(tx.trx, tx.tenantId);
          const sourceTags = await db.tenantJoin(
            db.table('tag_mappings as tm'),
            'tag_definitions as td',
            'tm.tag_id',
            'td.tag_id'
          )
            .where({
              'tm.tagged_type': 'client',
              'tm.tagged_id': input.source_client_id,
              'td.tagged_type': 'client',
            })
            .select('td.tag_text');

          const tagResult = await ensureClientTagMappings(
            tx,
            duplicateId,
            sourceTags.map((row: { tag_text: string }) => row.tag_text)
          );
          copiedTags = tagResult.added.length + tagResult.existing.length;
        }

        let copiedLocations = 0;
        if (input.copy_locations) {
          const locationRows = await tenantScopedTable(tx, 'client_locations')
            .where('client_id', input.source_client_id)
            .select('*');

          if (locationRows.length > 0) {
            const locationColumns = await getTableColumns(tx, 'client_locations');
            const inserts = locationRows.map((row: Record<string, unknown>) =>
              pickExistingFields(
                {
                  ...row,
                  location_id: uuidv4(),
                  client_id: duplicateId,
                  tenant: tx.tenantId,
                  created_at: nowIso,
                  updated_at: nowIso,
                },
                locationColumns,
                new Set([...LOCATION_TABLE_ALLOWED_FIELDS, 'location_id', 'tenant', 'client_id', 'created_at', 'updated_at'])
              )
            );

            await tenantScopedTable(tx, 'client_locations').insert(inserts);
            copiedLocations = inserts.length;
            for (const insert of inserts) {
              await publishLocationCreated(tx, {
                location_id: insert.location_id as string,
                client_id: duplicateId,
                is_default: Boolean(insert.is_default),
              });
            }
          }
        }

        const duplicateClient = await ensureClientExists(ctx, tx, duplicateId);

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.duplicate',
          changedData: {
            source_client_id: input.source_client_id,
            duplicate_client_id: duplicateId,
            copied_tags: copiedTags,
            copied_locations: copiedLocations,
          },
          details: { action_id: 'clients.duplicate', action_version: 1, client_id: duplicateId },
        });

        return {
          source_client: clientToSummary(source),
          duplicate_client: clientToSummary(duplicateClient),
          copied_tags: copiedTags,
          copied_locations: copiedLocations,
          // No field names: they would describe the source client's billing settings.
          ...(gated.refused.length > 0
            ? {
                warnings: [
                  'The client was created with default billing settings. The workflow publisher does not have permission to copy billing settings.',
                ],
              }
            : {}),
        };
      }),
  });

  // ---------------------------------------------------------------------------
  // A16 — clients.add_tag
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.add_tag',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      tags: z.array(workflowRequiredTagSchema).min(1).describe('One or more tags to attach to the client'),
      idempotency_key: z.string().optional().describe('Optional external idempotency key'),
    }),
    outputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      added: z.array(tagResultSchema),
      existing: z.array(tagResultSchema),
      added_count: z.number().int(),
      existing_count: z.number().int(),
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: {
      label: 'Add Tag to Client',
      category: 'Business Operations',
      description: 'Attach one or more tags to a client with idempotent mapping behavior',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'update' });

        await ensureClientExists(ctx, tx, input.client_id);
        const tagResult = await ensureClientTagMappings(tx, input.client_id, input.tags);

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.add_tag',
          changedData: {
            client_id: input.client_id,
            added_count: tagResult.added.length,
            existing_count: tagResult.existing.length,
          },
          details: { action_id: 'clients.add_tag', action_version: 1, client_id: input.client_id },
        });

        return {
          client_id: input.client_id,
          added: tagResult.added,
          existing: tagResult.existing,
          added_count: tagResult.added.length,
          existing_count: tagResult.existing.length,
        };
      }),
  });

  // ---------------------------------------------------------------------------
  // clients.set_default_contact_group
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.set_default_contact_group',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      contact_group_id: withWorkflowPicker(
        uuidSchema.nullable(),
        'Contact group of the client that new tickets are shared with. Null removes the default',
        'contact-group',
        ['client_id']
      ),
    }),
    outputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      previous_contact_group: contactGroupSummarySchema.nullable(),
      default_contact_group: contactGroupSummarySchema.nullable(),
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Set Default Contact Group',
      category: 'Business Operations',
      description: "Set or remove the client's default contact group for new tickets",
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        // The permission the client's groups are edited with on the client screen.
        await requirePermission(ctx, tx, { resource: 'contact', action: 'update' });
        await ensureClientExists(ctx, tx, input.client_id);

        const { previous, current } = await setClientDefaultContactGroup(tx.trx, tx.tenantId, {
          clientId: input.client_id,
          groupId: input.contact_group_id,
          actorUserId: tx.actorUserId,
        }).catch((error) => {
          if (isContactGroupMembershipError(error)) {
            throwActionError(ctx, {
              category: 'ValidationError',
              code: 'VALIDATION_ERROR',
              message: 'The contact group does not belong to this client',
              details: { field: 'contact_group_id' },
            });
          }
          throw error;
        });

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.set_default_contact_group',
          changedData: {
            client_id: input.client_id,
            previous_group_id: previous?.group_id ?? null,
            group_id: current?.group_id ?? null,
          },
          details: { action_id: 'clients.set_default_contact_group', action_version: 1, client_id: input.client_id },
        });

        return { client_id: input.client_id, previous_contact_group: previous, default_contact_group: current };
      }),
  });

  // ---------------------------------------------------------------------------
  // A17 — clients.assign_to_ticket
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.assign_to_ticket',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      contact_id: withWorkflowPicker(nullableUuidSchema.optional(), 'Optional contact id (null clears)', 'contact', ['client_id']),
      location_id: withWorkflowPicker(
        nullableUuidSchema.optional(),
        'Optional location id (null clears)',
        'client-location',
        ['client_id']
      ),
      reason: z.string().optional().describe('Optional reason/audit detail for the reassignment'),
      comment: z.string().optional().describe('Optional internal comment/audit detail for the reassignment'),
    }),
    outputSchema: z.object({
      ticket_id: withWorkflowPicker(uuidSchema, 'Ticket id', 'ticket'),
      previous_client_id: withWorkflowPicker(nullableUuidSchema, 'Previous client id', 'client'),
      current_client_id: withWorkflowPicker(nullableUuidSchema, 'Current client id', 'client'),
      previous_contact_id: withWorkflowPicker(nullableUuidSchema, 'Previous contact id', 'contact'),
      current_contact_id: withWorkflowPicker(nullableUuidSchema, 'Current contact id', 'contact'),
      previous_location_id: nullableUuidSchema,
      current_location_id: nullableUuidSchema,
    }),
    sideEffectful: true,
    idempotency: { mode: 'engineProvided' },
    ui: {
      label: 'Assign Client to Ticket',
      category: 'Business Operations',
      description: 'Move a ticket to a client and optionally set/clear contact and location',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'read' });
        await requirePermission(ctx, tx, { resource: 'ticket', action: 'update' });

        await ensureClientExists(ctx, tx, input.client_id);
        const ticket = await ensureTicketExists(ctx, tx, input.ticket_id);

        if (Object.prototype.hasOwnProperty.call(input, 'contact_id') && input.contact_id !== null && input.contact_id !== undefined) {
          const contact = await tenantScopedTable(tx, 'contacts')
            .where('contact_name_id', input.contact_id)
            .first();
          if (!contact) {
            throwActionError(ctx, {
              category: 'ActionError',
              code: 'NOT_FOUND',
              message: 'Contact not found',
              details: { contact_id: input.contact_id },
            });
          }
          if (contact.client_id !== input.client_id) {
            throwActionError(ctx, {
              category: 'ValidationError',
              code: 'VALIDATION_ERROR',
              message: 'contact_id must belong to the selected client',
              details: { contact_id: input.contact_id, client_id: input.client_id },
            });
          }
        }

        if (Object.prototype.hasOwnProperty.call(input, 'location_id') && input.location_id !== null && input.location_id !== undefined) {
          const location = await tenantScopedTable(tx, 'client_locations')
            .where('location_id', input.location_id)
            .first();
          if (!location) {
            throwActionError(ctx, {
              category: 'ActionError',
              code: 'NOT_FOUND',
              message: 'Location not found',
              details: { location_id: input.location_id },
            });
          }
          if (location.client_id !== input.client_id) {
            throwActionError(ctx, {
              category: 'ValidationError',
              code: 'VALIDATION_ERROR',
              message: 'location_id must belong to the selected client',
              details: { location_id: input.location_id, client_id: input.client_id },
            });
          }
        }

        const patch: Record<string, unknown> & TicketContactGroupState = {
          client_id: input.client_id,
        };
        await prepareTicketContactGroupPatch(tx.trx, tx.tenantId, ticket, patch);

        if (Object.prototype.hasOwnProperty.call(input, 'contact_id')) {
          patch.contact_name_id = input.contact_id ?? null;
        }
        // Changing the client without naming a contact clears the previous client's requester.
        await prepareTicketContactPatch(tx.trx, tx.tenantId, ticket as { client_id: string }, patch);

        if (Object.prototype.hasOwnProperty.call(input, 'location_id')) {
          patch.location_id = input.location_id ?? null;
        }

        await applyTicketPatch(tx.trx, {
          tenant: tx.tenantId,
          ticketId: input.ticket_id,
          patch,
          actor: { actorType: TICKET_ACTIVITY_ACTOR.WORKFLOW, userId: tx.actorUserId ?? null },
          source: TICKET_ACTIVITY_SOURCE.WORKFLOW,
          stampUserId: tx.actorUserId ?? null,
          // A client move can strand a seat technician. The release clears the assignee and team on
          // the same ticket; `settle` hands that back so the client change and the cleared assignee
          // read as one entry at the one stamp. A no-op (same client) skips this and writes nothing.
          // LEVERAGE: pattern ticket-placement-write — every tickets.client_id / tickets.board_id change settles the seat work state in its transaction
          settle: async (trx) => {
            const released = await releaseSeatTicketOnMove(trx, tx.tenantId, input.ticket_id, ticket, { ...ticket, client_id: input.client_id });
            return released.assigneeCleared ? { assigned_to: null, assigned_team_id: null } : undefined;
          },
        });

        // A contact group dropped by the client move is in `patch`, and contact_group_id is a curated
        // field, so the entry applyTicketPatch wrote above already carries it. No second entry.

        const after = await ensureTicketExists(ctx, tx, input.ticket_id);

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.assign_to_ticket',
          changedData: {
            ticket_id: input.ticket_id,
            previous_client_id: ticket.client_id ?? null,
            current_client_id: after.client_id ?? null,
            previous_contact_id: ticket.contact_name_id ?? null,
            current_contact_id: after.contact_name_id ?? null,
            previous_location_id: ticket.location_id ?? null,
            current_location_id: after.location_id ?? null,
          },
          details: {
            action_id: 'clients.assign_to_ticket',
            action_version: 1,
            client_id: input.client_id,
            reason: input.reason ?? null,
            comment: input.comment ?? null,
          },
        });

        return {
          ticket_id: input.ticket_id,
          previous_client_id: ticket.client_id ?? null,
          current_client_id: after.client_id ?? null,
          previous_contact_id: ticket.contact_name_id ?? null,
          current_contact_id: after.contact_name_id ?? null,
          previous_location_id: ticket.location_id ?? null,
          current_location_id: after.location_id ?? null,
        };
      }),
  });

  // ---------------------------------------------------------------------------
  // A18 — clients.add_note
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.add_note',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      body: z.string().min(1).describe('Note content to append to the client notes document'),
      idempotency_key: z.string().optional().describe('Optional external idempotency key'),
    }),
    outputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      document_id: uuidSchema,
      created_document: z.boolean(),
      updated_at: isoDateTimeSchema,
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: {
      label: 'Add Note to Client',
      category: 'Business Operations',
      description: 'Append a note block to the client notes document',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'update' });

        const client = await ensureClientExists(ctx, tx, input.client_id);
        const result = await appendClientNoteBlock(tx, client, input.body);

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.add_note',
          changedData: {
            client_id: input.client_id,
            document_id: result.document_id,
            created_document: result.created_document,
          },
          details: { action_id: 'clients.add_note', action_version: 1, client_id: input.client_id },
        });

        if (result.created_document) {
          await publishWorkflowDomainEvent({
            eventType: 'NOTE_CREATED',
            payload: buildNoteCreatedPayload({
              noteId: result.document_id,
              entityType: 'client',
              entityId: input.client_id,
              createdByUserId: tx.actorUserId,
              createdAt: result.updated_at,
              visibility: 'internal',
              bodyPreview: input.body,
            }),
            tenantId: tx.tenantId,
            occurredAt: result.updated_at,
            actorUserId: tx.actorUserId,
            idempotencyKey: `note_created:client:${input.client_id}:${result.document_id}`,
          });
        }

        return {
          client_id: input.client_id,
          document_id: result.document_id,
          created_document: result.created_document,
          updated_at: result.updated_at,
        };
      }),
  });

  // ---------------------------------------------------------------------------
  // A19 — clients.add_interaction
  // ---------------------------------------------------------------------------
  registry.register({
    id: 'clients.add_interaction',
    version: 1,
    inputSchema: z.object({
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      type_id: uuidSchema.describe('Interaction type id (system or tenant type)'),
      title: z.string().min(1),
      contact_id: withWorkflowPicker(uuidSchema.optional(), 'Optional contact id', 'contact', ['client_id']),
      ticket_id: withWorkflowPicker(uuidSchema.optional(), 'Optional ticket id', 'ticket'),
      notes: z.string().optional(),
      start_time: isoDateTimeSchema.optional(),
      end_time: isoDateTimeSchema.optional(),
      duration: z.number().int().nonnegative().optional(),
      status_id: uuidSchema.optional(),
      interaction_date: isoDateTimeSchema.optional(),
      idempotency_key: z.string().optional().describe('Optional external idempotency key'),
    }),
    outputSchema: z.object({
      interaction_id: uuidSchema,
      client_id: withWorkflowPicker(uuidSchema, 'Client id', 'client'),
      contact_id: withWorkflowPicker(nullableUuidSchema, 'Contact id', 'contact'),
      ticket_id: withWorkflowPicker(nullableUuidSchema, 'Ticket id', 'ticket'),
      type_id: uuidSchema,
      status_id: nullableUuidSchema,
      title: z.string(),
      notes: z.string().nullable(),
      interaction_date: isoDateTimeSchema,
      start_time: isoDateTimeSchema.nullable(),
      end_time: isoDateTimeSchema.nullable(),
      duration: z.number().int().nullable(),
      user_id: withWorkflowPicker(uuidSchema, 'User id', 'user'),
    }),
    sideEffectful: true,
    idempotency: { mode: 'actionProvided', key: actionProvidedKey },
    ui: {
      label: 'Add Interaction to Client',
      category: 'Business Operations',
      description: 'Log an interaction against a client using the workflow actor as owner',
    },
    handler: async (input, ctx) =>
      withTenantTransaction(ctx, async (tx) => {
        await requirePermission(ctx, tx, { resource: 'client', action: 'update' });

        await ensureClientExists(ctx, tx, input.client_id);

        if (input.contact_id) {
          const contact = await tenantScopedTable(tx, 'contacts')
            .where('contact_name_id', input.contact_id)
            .first();
          if (!contact) {
            throwActionError(ctx, {
              category: 'ActionError',
              code: 'NOT_FOUND',
              message: 'Contact not found',
              details: { contact_id: input.contact_id },
            });
          }
          if (contact.client_id !== input.client_id) {
            throwActionError(ctx, {
              category: 'ValidationError',
              code: 'VALIDATION_ERROR',
              message: 'contact_id must belong to the selected client',
              details: { contact_id: input.contact_id, client_id: input.client_id },
            });
          }
        }

        if (input.ticket_id) {
          const ticket = await tenantScopedTable(tx, 'tickets')
            .where('ticket_id', input.ticket_id)
            .first();
          if (!ticket) {
            throwActionError(ctx, {
              category: 'ActionError',
              code: 'NOT_FOUND',
              message: 'Ticket not found',
              details: { ticket_id: input.ticket_id },
            });
          }

          if (ticket.client_id && ticket.client_id !== input.client_id) {
            throwActionError(ctx, {
              category: 'ValidationError',
              code: 'VALIDATION_ERROR',
              message: 'ticket_id must belong to the selected client',
              details: { ticket_id: input.ticket_id, client_id: input.client_id },
            });
          }
        }

        await validateInteractionTypeId(ctx, tx, input.type_id, 'type_id');
        const statusId = input.status_id ?? (await getDefaultInteractionStatusId(ctx, tx));
        const interactionDate = input.interaction_date ?? new Date().toISOString();

        const insertRow = {
          tenant: tx.tenantId,
          interaction_id: uuidv4(),
          type_id: input.type_id,
          contact_name_id: input.contact_id ?? null,
          client_id: input.client_id,
          user_id: tx.actorUserId,
          ticket_id: input.ticket_id ?? null,
          title: input.title,
          notes: input.notes ?? null,
          interaction_date: interactionDate,
          start_time: input.start_time ?? interactionDate,
          end_time: input.end_time ?? interactionDate,
          duration: input.duration ?? 0,
          status_id: statusId,
        };

        let created: any;
        try {
          [created] = await tenantScopedTable(tx, 'interactions').insert(insertRow).returning('*');
        } catch (error) {
          rethrowAsStandardError(ctx, error);
        }

        await writeRunAudit(ctx, tx, {
          operation: 'workflow_action:clients.add_interaction',
          changedData: {
            interaction_id: created.interaction_id,
            client_id: created.client_id,
            ticket_id: created.ticket_id ?? null,
            contact_id: created.contact_name_id ?? null,
            type_id: created.type_id,
          },
          details: {
            action_id: 'clients.add_interaction',
            action_version: 1,
            client_id: created.client_id,
            interaction_id: created.interaction_id,
          },
        });

        await publishWorkflowDomainEvent({
          eventType: 'INTERACTION_LOGGED',
          payload: buildInteractionLoggedPayload({
            interactionId: created.interaction_id,
            clientId: created.client_id,
            contactId: created.contact_name_id ?? undefined,
            interactionType: String(created.type_name ?? created.type_id ?? 'interaction'),
            interactionOccurredAt:
              created.interaction_date instanceof Date
                ? created.interaction_date.toISOString()
                : String(created.interaction_date),
            loggedByUserId: created.user_id,
            subject: created.title ?? undefined,
            outcome: created.status_name ?? undefined,
          }),
          tenantId: tx.tenantId,
          occurredAt:
            created.interaction_date instanceof Date
              ? created.interaction_date.toISOString()
              : String(created.interaction_date),
          actorUserId: tx.actorUserId,
          idempotencyKey: `interaction_logged:${created.interaction_id}`,
        });

        return {
          interaction_id: created.interaction_id,
          client_id: created.client_id,
          contact_id: created.contact_name_id ?? null,
          ticket_id: created.ticket_id ?? null,
          type_id: created.type_id,
          status_id: created.status_id ?? null,
          title: created.title,
          notes: created.notes ?? null,
          interaction_date:
            created.interaction_date instanceof Date
              ? created.interaction_date.toISOString()
              : String(created.interaction_date),
          start_time:
            created.start_time instanceof Date
              ? created.start_time.toISOString()
              : created.start_time
                ? String(created.start_time)
                : null,
          end_time:
            created.end_time instanceof Date
              ? created.end_time.toISOString()
              : created.end_time
                ? String(created.end_time)
                : null,
          duration: typeof created.duration === 'number' ? created.duration : created.duration ? Number(created.duration) : null,
          user_id: created.user_id,
        };
      }),
  });
}
