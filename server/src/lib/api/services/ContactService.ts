/**
 * Contact Service
 * Business logic for contact-related operations
 */

import { Knex } from 'knex';
import { BaseService, ListResult, ServiceContext, withTransaction, tenantDb, runWithTenant } from '@alga-psa/db';
import { createClientScopeContext, permitsContactRecordRead } from '@alga-psa/authorization/clientScopeAuthorization';
import { subjectFromServiceContext } from './serviceContextSubject';
import { getContactAvatarUrl } from '@alga-psa/formatting/avatarUtils';
import { displayTagKey, loadDisplayTagsForEntities } from '@alga-psa/tags/lib/loadDisplayTags';
import { displayAudienceForUser } from '@alga-psa/tags/lib/tagDisplayRules';
import { deleteEntityImage, uploadEntityImage } from '@alga-psa/storage';
import { ContactModel, deleteContactCascade } from '@alga-psa/shared/models/contactModel';
import { ContactEmailInUseError, createContactAs, isContactEmailInUseError } from '@alga-psa/shared/models/contactCreateCommand';
import { describeContactEmailConflict, isEmailOwnershipError } from '@alga-psa/shared/models/contactEmailOwnership';
import enContactLocale from '../../../../public/locales/en/msp/contacts.json';
import { deleteEntityWithValidation } from '@alga-psa/core/server';
import { deleteEntityTags } from '@alga-psa/tags/lib/tagCleanup';
import { listGroupsForContacts, type ContactGroupSummary } from '@alga-psa/shared/models/contactGroupMembership';
import { getContactLocationsForContacts } from '@alga-psa/shared/models/contactLocation';
import {
  CONTACT_LOCATION_CLIENT_MISMATCH,
  isContactLocationClientMismatch,
  replaceContactLocations,
} from '@alga-psa/clients/models/contactLocation';
import type { ContactLocationInput, ContactWorkArrangement } from '@alga-psa/types';
import { IContact } from 'server/src/interfaces/contact.interfaces';
import { publishNonCatalogWorkflowEvent, publishWorkflowEvent } from 'server/src/lib/eventBus/publishers';
import {
  buildContactArchivedPayload,
  buildContactUpdatedPayload,
} from '@alga-psa/workflow-streams';
import { ConflictError, NotFoundError, ValidationError } from '../middleware/apiMiddleware';
import {
  ContactFilterData,
  ContactSearchData,
  CreateContactData,
  UpdateContactData,
} from '../schemas/contact';
import { ListOptions } from '../controllers/types';

type ContactListRow = Omit<IContact, 'phone_numbers'> & {
  phone_numbers?: IContact['phone_numbers'];
  client_name?: string | null;
};

/**
 * `locations` and the primary on every contact-returning response, in one batched read per page.
 * The list, the single read, create, update, search and export all go through here so no surface
 * quietly omits the field.
 */
async function attachLocations<T extends IContact>(
  conn: Knex,
  tenant: string,
  contacts: T[],
): Promise<T[]> {
  if (contacts.length === 0) return contacts;
  const byContact = await getContactLocationsForContacts(
    conn,
    tenant,
    contacts.map((contact) => contact.contact_name_id),
  );
  return contacts.map((contact) => ({
    ...contact,
    locations: byContact.get(contact.contact_name_id) ?? [],
  }));
}

/** The links every contact response carries: `locations`, and `contact_groups` in one more batched read. */
async function attachLinks<T extends IContact>(
  conn: Knex,
  tenant: string,
  contacts: T[],
): Promise<Array<T & { contact_groups: ContactGroupSummary[] }>> {
  const withLocations = await attachLocations(conn, tenant, contacts);
  const byContact = await listGroupsForContacts(conn, tenant, contacts);
  return withLocations.map((contact) => ({
    ...contact,
    contact_groups: byContact.get(contact.contact_name_id) ?? [],
  }));
}

function maybeUserActorFromContext(context: ServiceContext) {
  if (typeof context.userId !== 'string' || !context.userId) return undefined;
  return { actorType: 'USER' as const, actorUserId: context.userId };
}

function normalizePhoneForSearch(value: string): string {
  return value.replace(/\D/g, '');
}

function normalizeEmailForSearch(value: string): string {
  return value.trim().toLowerCase();
}

function applyEmailSearchClause(
  query: Knex.QueryBuilder,
  knex: Knex,
  tenant: string,
  value: string,
  contactAlias = 'c'
): void {
  const normalizedEmail = normalizeEmailForSearch(value);
  const scopedDb = tenantDb(knex, tenant);
  query.where(function emailSearch() {
    this.whereILike(`${contactAlias}.email`, `%${value}%`)
      .orWhereExists(
        scopedDb.subquery('contact_additional_email_addresses as caea')
          .select(knex.raw('1'))
          .whereRaw(`caea.contact_name_id = ${contactAlias}.contact_name_id`)
          .andWhere(function matchAdditionalEmail() {
            this.whereILike('caea.email_address', `%${value}%`);
            if (normalizedEmail) {
              this.orWhere('caea.normalized_email_address', 'like', `%${normalizedEmail}%`);
            }
          })
      );
  });
}

function applyDefaultPhoneJoins(query: Knex.QueryBuilder, knex: Knex, tenant: string, contactAlias = 'c'): Knex.QueryBuilder {
  const scopedDb = tenantDb(knex, tenant);
  scopedDb.tenantJoinFirstMatching(query, 'contact_phone_numbers', 'cpn_default', `${contactAlias}.contact_name_id`, 'contact_name_id', {
    type: 'left',
    rootTenantColumn: `${contactAlias}.tenant`,
    where: (childQuery, alias) => childQuery.where(`${alias}.is_default`, true),
    orderBy: [
      { column: 'updated_at', order: 'desc' },
      { column: 'created_at', order: 'desc' },
      { column: 'contact_phone_number_id', order: 'desc' },
    ],
  });
  scopedDb.tenantJoin(query, 'contact_phone_type_definitions as cptd_default', 'cpn_default.custom_phone_type_id', 'cptd_default.contact_phone_type_id', {
    type: 'left',
    rootTenantColumn: 'cpn_default.tenant',
  });
  return query;
}

/** API messages are English; the keys are the same ones the UI formatter reads. */
function englishContactText(key: string, params: Record<string, string> = {}): string {
  const text = key.split('.').reduce<unknown>(
    (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
    enContactLocale as unknown
  );
  return typeof text === 'string'
    ? text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => params[name] ?? '')
    : key;
}

/**
 * May the API caller read the contact that owns a conflicting email (and its client)? The same decision every other
 * conflict path makes (permitsContactRecordRead: contact read, client read when the owner has a client, bundle scope
 * over both). The transport may attach only ids, so the caller's user type is read from the database when it is
 * missing; roles are always read from the database by user id. Anything undecidable answers false.
 */
async function apiCallerMayReadContactRecord(
  conn: Knex | Knex.Transaction,
  context: ServiceContext,
  record: { contactNameId: string; clientId: string | null }
): Promise<boolean> {
  try {
    const subject = { ...subjectFromServiceContext(context), tenant: context.tenant };
    if (!subject.user_type) {
      const row = await tenantDb(conn, context.tenant).table('users').where('user_id', context.userId).first('user_type');
      if (!row?.user_type) return false;
      subject.user_type = row.user_type;
    }
    const scope = await createClientScopeContext(conn, context.tenant, subject);
    return await permitsContactRecordRead(conn, context.tenant, subject, record, scope);
  } catch {
    return false;
  }
}

/**
 * An email-ownership conflict names its owner only when the API caller may read that contact and its client;
 * otherwise it is main's generic "already in use" result, byte for byte.
 */
async function throwContactModelApiErrorForCaller(
  error: unknown,
  context: ServiceContext,
  conn: Knex | Knex.Transaction
): Promise<never> {
  if (isEmailOwnershipError(error)) {
    const owner = error.conflict;
    const mayRead = await apiCallerMayReadContactRecord(conn, context, {
      contactNameId: owner.contactNameId,
      clientId: owner.clientId,
    });
    if (mayRead) {
      throw new ConflictError(describeContactEmailConflict(owner, true, englishContactText));
    }
    throwContactModelApiError(new ContactEmailInUseError());
  }
  throwContactModelApiError(error);
}

function throwContactModelApiError(error: unknown): never {
  if (!(error instanceof Error)) {
    throw error;
  }

  // A location of another client is a bad request, not a server fault: it carries a code rather
  // than a message prefix, so it would otherwise fall through to a 500.
  if (isContactLocationClientMismatch(error)) {
    throw new ValidationError('Validation failed', [
      { path: ['locations'], message: error.message, code: CONTACT_LOCATION_CLIENT_MISMATCH },
    ]);
  }

  // The generic duplicate-email result maps like EMAIL_EXISTS (409), by its stable code rather than its text.
  if (isContactEmailInUseError(error)) {
    throw new ConflictError(error.message.replace(/^EMAIL_EXISTS:\s*/, ''));
  }

  const message = error.message;
  const [, prefix, rawDetail] = message.match(/^([A-Z_]+):\s*(.*)$/) ?? [];
  const detail = rawDetail || message;

  switch (prefix) {
    case 'VALIDATION_ERROR':
      throw new ValidationError('Validation failed', [
        { path: [], message: detail },
      ]);
    case 'EMAIL_EXISTS':
      throw new ConflictError(detail);
    case 'FOREIGN_KEY_ERROR':
      throw new ValidationError('Validation failed', [
        { path: ['client_id'], message: detail },
      ]);
    case 'NOT_FOUND':
      throw new NotFoundError(detail || 'Contact not found');
    default:
      throw error;
  }
}

export class ContactService extends BaseService<IContact> {
  constructor() {
    super({
      tableName: 'contacts',
      primaryKey: 'contact_name_id',
      tenantColumn: 'tenant',
      searchableFields: ['full_name', 'email', 'role'],
      defaultSort: 'full_name',
      defaultOrder: 'asc',
    });
  }

  /**
   * The contacts the caller may read, as one SQL predicate (the same compiled narrowing the contact actions use, with
   * the API key's bundles folded into the subject). Free for a caller nothing narrows.
   */
  private async contactNarrowing(conn: Knex | Knex.Transaction, context: ServiceContext, alias: string) {
    return (await createClientScopeContext(conn, context.tenant, subjectFromServiceContext(context))).narrowing('contact', alias);
  }

  // LEVERAGE: pattern rest-assert-in-scope — twin of ClientService.assertClientInScope.
  /** 404 for a contact the caller may not read: an out-of-scope contact is indistinguishable from a missing one. */
  private async assertContactInScope(conn: Knex | Knex.Transaction, contactId: string, context: ServiceContext): Promise<void> {
    const scope = await createClientScopeContext(conn, context.tenant, subjectFromServiceContext(context));
    if (!(await scope.permits('contact', contactId))) {
      throw new NotFoundError('Contact not found');
    }
  }

  async list(options: ListOptions, context: ServiceContext): Promise<ListResult<IContact>> {
    const { knex } = await this.getKnex();
    const {
      page = 1,
      limit = 25,
      filters = {} as ContactFilterData,
      sort,
      order,
    } = options;

    const scopedDb = tenantDb(knex, context.tenant);
    let dataQuery = scopedDb.table('contacts as c');
    dataQuery = scopedDb.tenantJoin(dataQuery, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
    dataQuery = applyDefaultPhoneJoins(dataQuery, knex, context.tenant);

    let countQuery = scopedDb.table('contacts as c');
    countQuery = scopedDb.tenantJoin(countQuery, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
    countQuery = applyDefaultPhoneJoins(countQuery, knex, context.tenant);

    dataQuery = this.applyContactFilters(dataQuery, filters, knex, context.tenant);
    countQuery = this.applyContactFilters(countQuery, filters, knex, context.tenant);

    // Narrow both queries before pagination: the page and the total cover the readable set.
    const narrowing = await this.contactNarrowing(knex, context, 'c');
    narrowing.apply(dataQuery);
    narrowing.apply(countQuery);

    const sortField = sort || this.defaultSort;
    const sortOrder = order || this.defaultOrder;

    if (sortField === 'client_name') {
      dataQuery = dataQuery.orderBy('comp.client_name', sortOrder);
    } else if (sortField === 'phone_number') {
      dataQuery = dataQuery.orderBy('cpn_default.phone_number', sortOrder).orderBy('c.full_name', 'asc');
    } else {
      dataQuery = dataQuery.orderBy(`c.${sortField}`, sortOrder);
    }

    dataQuery = dataQuery
      .limit(limit)
      .offset((page - 1) * limit)
      .select(
        'c.*',
        'comp.client_name',
        'cpn_default.phone_number as default_phone_number',
        knex.raw('COALESCE(cptd_default.label, cpn_default.canonical_type) as default_phone_type')
      );

    const [contacts, [{ count }]] = await Promise.all([
      dataQuery,
      countQuery.countDistinct('c.contact_name_id as count') as unknown as Promise<Array<{ count: string }>>,
    ]);

    const contactsWithPhones = await withTransaction(knex, async (trx) =>
      ContactModel.hydrateContactsWithPhoneNumbers(contacts as any[], context.tenant, trx)
    );

    const [contactsWithAvatars, displayTags] = await Promise.all([
      Promise.all(
        contactsWithPhones.map(async (contact: IContact) => ({
          ...contact,
          avatarUrl: await getContactAvatarUrl(contact.contact_name_id, context.tenant),
        }))
      ),
      // Chip tags for picker rows (tag display rules, caller audience): one query for the page.
      loadDisplayTagsForEntities(knex, context.tenant, displayAudienceForUser(context.user), [
        { taggedType: 'contact', ids: contactsWithPhones.map((contact: IContact) => contact.contact_name_id) },
      ]),
    ]);

    return {
      data: (await attachLinks(knex, context.tenant, contactsWithAvatars as IContact[])).map((contact) => ({
        ...contact,
        display_tags: displayTags.get(displayTagKey('contact', contact.contact_name_id)) ?? [],
      })),
      total: parseInt(count as string, 10),
    };
  }

  async getById(id: string, context: ServiceContext): Promise<IContact | null> {
    const { knex } = await this.getKnex();

    const contact = await withTransaction(knex, async (trx) => {
      const scopedDb = tenantDb(trx, context.tenant);
      const contactQuery = scopedDb.table('contacts as c');
      scopedDb.tenantJoin(contactQuery, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
      scopedDb.tenantJoinFirstMatching(contactQuery, 'client_locations', 'cl', 'comp.client_id', 'client_id', {
        type: 'left',
        rootTenantColumn: 'comp.tenant',
        where: (childQuery, alias) => childQuery.where({
          [`${alias}.is_default`]: true,
          [`${alias}.is_active`]: true,
        }),
        orderBy: [
          { column: 'updated_at', order: 'desc' },
          { column: 'created_at', order: 'desc' },
          { column: 'location_id', order: 'desc' },
        ],
      });
      (await this.contactNarrowing(trx, context, 'c')).apply(contactQuery);
      const baseContact = await applyDefaultPhoneJoins(contactQuery, trx, context.tenant)
        .where('c.contact_name_id', id)
        .select(
          'c.*',
          'comp.client_name',
          'cl.email as client_email',
          'cl.phone as client_phone',
          'comp.is_inactive as client_inactive',
          'cpn_default.phone_number as default_phone_number',
          knex.raw('COALESCE(cptd_default.label, cpn_default.canonical_type) as default_phone_type')
        )
        .first();

      if (!baseContact) {
        return null;
      }

      const [hydrated] = await ContactModel.hydrateContactsWithPhoneNumbers([baseContact as any], context.tenant, trx);
      const [withLinks] = await attachLinks(trx, context.tenant, [hydrated as IContact]);
      return withLinks;
    });

    if (!contact) {
      return null;
    }

    const [avatarUrl, displayTags] = await Promise.all([
      getContactAvatarUrl(id, context.tenant),
      loadDisplayTagsForEntities(knex, context.tenant, displayAudienceForUser(context.user), [
        { taggedType: 'contact', ids: [id] },
      ]),
    ]);

    return {
      ...contact,
      avatarUrl,
      // Chip tags (tag display rules for the caller's audience), as the web pickers and ticket header show them.
      display_tags: displayTags.get(displayTagKey('contact', id)) ?? [],
    } as IContact;
  }

  async create(data: Partial<IContact>, context: ServiceContext): Promise<IContact> {
    const { knex } = await this.getKnex();

    const contact = await withTransaction(knex, async (trx) => {
      // The one contact create command: RBAC, record-create authorization on the candidate's client, the
      // scope-projected duplicate check, the insert and the after-commit `contact.created` event. API-key
      // contexts carry the loaded internal user, so `user_id` and `user_type` are always present.
      const created = await createContactAs(trx, {
        tenant: context.tenant,
        actor: subjectFromServiceContext(context),
        input: {
          full_name: data.full_name ?? '',
          client_id: data.client_id ?? undefined,
          manager_contact_id: data.manager_contact_id ?? undefined,
          phone_numbers: data.phone_numbers ?? [],
          email: data.email ?? undefined,
          primary_email_canonical_type: data.primary_email_canonical_type ?? undefined,
          primary_email_custom_type: data.primary_email_custom_type ?? undefined,
          primary_email_custom_type_id: data.primary_email_custom_type_id ?? undefined,
          additional_email_addresses: data.additional_email_addresses ?? [],
          role: data.role ?? undefined,
          notes: data.notes ?? undefined,
          is_inactive: data.is_inactive ?? false,
          work_arrangement: (data as { work_arrangement?: ContactWorkArrangement | null }).work_arrangement ?? undefined,
        },
      });

      // Same transaction as the contact, so a cross-client location rolls the contact back too.
      const locations = (data as { locations?: ContactLocationInput[] }).locations;
      if (locations !== undefined) {
        await replaceContactLocations(trx, context.tenant, created.contact_name_id, locations, {
          createdBy: typeof context.userId === 'string' ? context.userId : null,
        });
      }

      if ((data as any).tags && (data as any).tags.length > 0) {
        await this.handleTags(created.contact_name_id, (data as any).tags, context, trx);
      }

      const hydrated = await ContactModel.getContactById(created.contact_name_id, context.tenant, trx);
      if (!hydrated) return hydrated;
      const [withLinks] = await attachLinks(trx, context.tenant, [hydrated]);
      return withLinks;
    }).catch((error) => throwContactModelApiErrorForCaller(error, context, knex));

    if (!contact) {
      throw new NotFoundError('Contact not found');
    }

    // `contact.created` is queued by the create command and publishes after this transaction commits.
    return contact;
  }

  /** Same storage path as the web contact page (contactAvatarActions). */
  async uploadAvatar(
    contactId: string,
    file: File,
    context: ServiceContext
  ): Promise<{ success: boolean; message: string; avatarUrl?: string | null }> {
    const existing = await this.getById(contactId, context);
    if (!existing) {
      throw new NotFoundError('Contact not found');
    }
    const result = await uploadEntityImage('contact', contactId, file, context.userId, context.tenant, 'contact_avatar', true);
    if (!result.success) {
      throw new ValidationError(result.message || 'Failed to upload contact avatar');
    }
    return { success: true, message: 'Avatar uploaded successfully', avatarUrl: result.imageUrl ?? null };
  }

  async deleteAvatar(contactId: string, context: ServiceContext): Promise<{ success: boolean; message: string }> {
    const existing = await this.getById(contactId, context);
    if (!existing) {
      throw new NotFoundError('Contact not found');
    }
    await deleteEntityImage('contact', contactId, context.userId, context.tenant);
    return { success: true, message: 'Avatar deleted successfully' };
  }

  async createContact(data: CreateContactData, context: ServiceContext): Promise<IContact> {
    return this.create(data as Partial<IContact>, context);
  }

  async update(id: string, data: UpdateContactData, context: ServiceContext): Promise<IContact> {
    const { knex } = await this.getKnex();

    const result = await withTransaction(knex, async (trx) => {
      await this.assertContactInScope(trx, id, context);
      const before = await ContactModel.getContactById(id, context.tenant, trx);
      if (!before) {
        throw new NotFoundError('Contact not found');
      }

      // ContactModel already dropped the links when the client changed; an explicit `locations`
      // then writes the new set, and an omitted one leaves whatever survived.
      const updated = await ContactModel.updateContact(id, data, context.tenant, trx, {
        actorUserId: typeof context.userId === 'string' ? context.userId : undefined,
        source: 'rest_api',
      });
      const locations = (data as { locations?: ContactLocationInput[] }).locations;
      if (locations !== undefined) {
        await replaceContactLocations(trx, context.tenant, id, locations, {
          createdBy: typeof context.userId === 'string' ? context.userId : null,
        });
      }
      const [after] = await attachLinks(trx, context.tenant, [updated]);

      if (data.tags) {
        await this.handleTags(id, data.tags, context, trx);
      }

      const updatedFieldKeys = Object.keys(data).filter((key) => (data as Record<string, unknown>)[key] !== undefined);
      return { before, after, updatedFieldKeys };
    }).catch((error) => throwContactModelApiErrorForCaller(error, context, knex));

    const occurredAt = result.after.updated_at ?? new Date().toISOString();
    const actor = maybeUserActorFromContext(context);
    const clientId = result.after.client_id ?? result.before.client_id;

    // Client-less contacts emit too: the webhook layer carries client_id only when present.
    const wasInactive = Boolean(result.before.is_inactive);
    const isInactive = Boolean(result.after.is_inactive);
    if (!wasInactive && isInactive) {
      await publishWorkflowEvent({
        eventType: 'CONTACT_ARCHIVED',
        payload: buildContactArchivedPayload({
          contactId: id,
          clientId,
          archivedByUserId: typeof context.userId === 'string' ? context.userId : undefined,
          archivedAt: occurredAt,
        }),
        ctx: { tenantId: context.tenant, occurredAt, actor },
        idempotencyKey: `contact_archived:${id}:${occurredAt}`,
      });
    }

    const updatedPayload = buildContactUpdatedPayload({
      contactId: id,
      clientId,
      before: result.before as any,
      after: result.after as any,
      updatedFieldKeys: result.updatedFieldKeys,
      updatedByUserId: typeof context.userId === 'string' ? context.userId : undefined,
      updatedAt: occurredAt,
    });

    const updatedFields = (updatedPayload as any).updatedFields;
    const changes = (updatedPayload as any).changes;
    if ((Array.isArray(updatedFields) && updatedFields.length) || (changes && Object.keys(changes).length)) {
      await publishWorkflowEvent({
        eventType: 'CONTACT_UPDATED',
        payload: updatedPayload,
        ctx: { tenantId: context.tenant, occurredAt, actor },
        idempotencyKey: `contact_updated:${id}:${occurredAt}`,
      });
    }

    return result.after;
  }

  async getContactsByClient(clientId: string, context: ServiceContext): Promise<IContact[]> {
    const { knex } = await this.getKnex();
    const contacts = await withTransaction(knex, async (trx) => {
      const scopedDb = tenantDb(trx, context.tenant);
      const contactsQuery = scopedDb.table('contacts as c');
      scopedDb.tenantJoin(contactsQuery, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
      (await this.contactNarrowing(trx, context, 'c')).apply(contactsQuery);
      const rows = await applyDefaultPhoneJoins(contactsQuery, trx, context.tenant)
        .where('c.client_id', clientId)
        .select(
          'c.*',
          'comp.client_name',
          'cpn_default.phone_number as default_phone_number',
          knex.raw('COALESCE(cptd_default.label, cpn_default.canonical_type) as default_phone_type')
        )
        .orderBy('c.full_name', 'asc');

      const hydrated = await ContactModel.hydrateContactsWithPhoneNumbers(rows as any[], context.tenant, trx);
      return attachLinks(trx, context.tenant, hydrated as IContact[]);
    });

    return Promise.all(
      contacts.map(async (contact) => ({
        ...contact,
        avatarUrl: await getContactAvatarUrl(contact.contact_name_id, context.tenant),
      }))
    );
  }

  async delete(id: string, context: ServiceContext): Promise<void> {
    const { knex } = await this.getKnex();

    const deletedContact = await withTransaction(knex, async (trx) => {
      await this.assertContactInScope(trx, id, context);
      const before = await ContactModel.getContactById(id, context.tenant, trx);
      if (!before) {
        throw new NotFoundError('Contact not found');
      }
      return before;
    });

    // Same dependency gate the MSP action runs: a contact with a portal user (or
    // tickets, interactions, …) must not be deleted out from under it, or the
    // account is stranded — unable to sign in and unable to be invited again.
    // deleteEntityTags (inside deleteContactCascade) resolves its tenant from the
    // AsyncLocalStorage context rather than the trx/tenant args, which the UI
    // actions get for free from withAuth's runWithTenant wrapper; this REST path
    // has no such wrapper, so it establishes the context itself.
    const result = await runWithTenant(context.tenant, () =>
      deleteEntityWithValidation(
        'contact',
        id,
        knex,
        context.tenant,
        async (trx, tenant) => {
          const deleted = await deleteContactCascade(trx, tenant, id, {
            deleteTags: (tagTrx, contactId) => deleteEntityTags(tagTrx, contactId, 'contact'),
          });
          if (!deleted) {
            throw new NotFoundError('Contact not found');
          }
        }
      )
    );

    if (!result.deleted) {
      throw new ConflictError(
        result.message || 'Contact cannot be deleted while dependent records exist',
        {
          code: result.code,
          dependencies: result.dependencies,
          alternatives: result.alternatives,
        }
      );
    }

    const occurredAt = new Date().toISOString();
    const actor = maybeUserActorFromContext(context);
    await publishNonCatalogWorkflowEvent({
      eventType: 'CONTACT_DELETED',
      payload: {
        contactId: id,
        ...(deletedContact.client_id ? { clientId: deletedContact.client_id } : {}),
        ...(typeof context.userId === 'string' ? { deletedByUserId: context.userId } : {}),
        deletedAt: occurredAt,
      },
      ctx: { tenantId: context.tenant, occurredAt, actor },
      idempotencyKey: `contact_deleted:${id}:${occurredAt}`,
    });
  }

  async search(searchData: ContactSearchData, context: ServiceContext): Promise<IContact[]> {
    const { knex } = await this.getKnex();

    const scopedDb = tenantDb(knex, context.tenant);
    let query = scopedDb.table('contacts as c');
    query = scopedDb.tenantJoin(query, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
    query = applyDefaultPhoneJoins(query, knex, context.tenant);

    (await this.contactNarrowing(knex, context, 'c')).apply(query);

    if (!searchData.include_inactive) {
      query = query.where('c.is_inactive', false);
    }

    if (searchData.client_id) {
      query = query.where('c.client_id', searchData.client_id);
    }

    const searchFields = searchData.fields || ['full_name', 'email', 'phone_number', 'role'];
    query = query.where((subQuery) => {
      searchFields.forEach((field, index) => {
        const method = index === 0 ? 'where' : 'orWhere';
        if (field === 'phone_number') {
          const normalizedDigits = normalizePhoneForSearch(searchData.query);
          subQuery[method](function phoneSearch() {
            this.whereExists(
              scopedDb.subquery('contact_phone_numbers as cpn')
                .select(knex.raw('1'))
                .whereRaw('cpn.contact_name_id = c.contact_name_id')
                .andWhere(function matchPhone() {
                  this.whereILike('cpn.phone_number', `%${searchData.query}%`);
                  if (normalizedDigits) {
                    this.orWhere('cpn.normalized_phone_number', 'like', `%${normalizedDigits}%`);
                  }
                })
            );
          });
        } else if (field === 'email') {
          subQuery[method](function emailSearch() {
            applyEmailSearchClause(this, knex, context.tenant, searchData.query, 'c');
          });
        } else {
          subQuery[method](`c.${field}`, 'ilike', `%${searchData.query}%`);
        }
      });

      subQuery.orWhereILike('comp.client_name', `%${searchData.query}%`);
    });

    const contacts = await query
      .select(
        'c.*',
        'comp.client_name',
        'cpn_default.phone_number as default_phone_number',
        knex.raw('COALESCE(cptd_default.label, cpn_default.canonical_type) as default_phone_type')
      )
      .limit(searchData.limit || 25)
      .orderBy('c.full_name', 'asc');

    const hydratedContacts = await withTransaction(knex, async (trx) => {
      const hydrated = await ContactModel.hydrateContactsWithPhoneNumbers(contacts as any[], context.tenant, trx);
      return attachLinks(trx, context.tenant, hydrated as IContact[]);
    });

    return Promise.all(
      hydratedContacts.map(async (contact) => ({
        ...contact,
        avatarUrl: await getContactAvatarUrl(contact.contact_name_id, context.tenant),
      }))
    );
  }

  async getContactStats(context: ServiceContext): Promise<any> {
    const { knex } = await this.getKnex();

    // Statistics cover the contacts the caller may read.
    const narrowing = await this.contactNarrowing(knex, context, 'contacts');
    const [totalStats, roleStats, recentStats] = await Promise.all([
      narrowing.apply(tenantDb(knex, context.tenant).table('contacts'))
        .select(
          knex.raw('COUNT(*) as total_contacts'),
          knex.raw('COUNT(CASE WHEN is_inactive = false THEN 1 END) as active_contacts'),
          knex.raw('COUNT(CASE WHEN is_inactive = true THEN 1 END) as inactive_contacts'),
          knex.raw('COUNT(CASE WHEN client_id IS NOT NULL THEN 1 END) as contacts_with_client'),
          knex.raw('COUNT(CASE WHEN client_id IS NULL THEN 1 END) as contacts_without_client')
        )
        .first(),
      narrowing.apply(tenantDb(knex, context.tenant).table('contacts'))
        .whereNotNull('role')
        .where('role', '!=', '')
        .groupBy('role')
        .select('role', knex.raw('COUNT(*) as count')),
      narrowing.apply(tenantDb(knex, context.tenant).table('contacts'))
        .where('created_at', '>=', knex.raw("now() - interval '30 days'"))
        .count('* as recent_contacts')
        .first(),
    ]);

    return {
      total_contacts: parseInt(totalStats.total_contacts as string, 10),
      active_contacts: parseInt(totalStats.active_contacts as string, 10),
      inactive_contacts: parseInt(totalStats.inactive_contacts as string, 10),
      contacts_with_client: parseInt(totalStats.contacts_with_client as string, 10),
      contacts_without_client: parseInt(totalStats.contacts_without_client as string, 10),
      contacts_by_role: roleStats.reduce((acc: any, row: any) => {
        acc[row.role] = parseInt(row.count, 10);
        return acc;
      }, {}),
      recent_contacts: parseInt((recentStats?.recent_contacts as string) || '0', 10),
    };
  }

  async exportContacts(
    filters: ContactFilterData,
    format: 'csv' | 'json',
    context: ServiceContext
  ): Promise<string> {
    const { knex } = await this.getKnex();

    const scopedDb = tenantDb(knex, context.tenant);
    let query = scopedDb.table('contacts as c');
    query = scopedDb.tenantJoin(query, 'clients as comp', 'c.client_id', 'comp.client_id', { type: 'left' });
    query = applyDefaultPhoneJoins(query, knex, context.tenant);

    query = this.applyContactFilters(query, {
      is_inactive: false,
      ...filters,
    }, knex, context.tenant);

    // The export reads the contacts the caller may read, through the same narrowing as the contact list:
    // contacts of clients outside the caller's scope, and contacts with no client, are not exported.
    (await (await createClientScopeContext(knex, context.tenant, subjectFromServiceContext(context))).narrowing('contact', 'c')).apply(query);

    const baseRows = await query
      .select(
        'c.contact_name_id',
        'c.full_name',
        'c.email',
        'c.role',
        'c.is_inactive',
        'c.work_arrangement',
        'c.created_at',
        'comp.client_name',
        'cpn_default.phone_number as default_phone_number',
        knex.raw('COALESCE(cptd_default.label, cpn_default.canonical_type) as default_phone_type')
      )
      .orderBy('c.full_name', 'asc');

    const contacts = await attachLocations(knex, context.tenant, baseRows as IContact[]);

    if (format === 'json') {
      return JSON.stringify(contacts, null, 2);
    }

    const headers = [
      'ID', 'Full Name', 'Email', 'Phone', 'Phone Type', 'Role',
      'Client', 'Inactive', 'Work Arrangement', 'Locations', 'Primary Location', 'Created At',
    ];

    const rows = contacts.map((contact: any) => [
      contact.contact_name_id,
      contact.full_name,
      contact.email,
      contact.default_phone_number,
      contact.default_phone_type || '',
      contact.role || '',
      contact.client_name || '',
      contact.is_inactive ? 'Yes' : 'No',
      contact.work_arrangement || '',
      // "Warehouse; Head office" — the same separator CSV import reads back.
      (contact.locations ?? []).map((location: any) => location.location_name ?? '').filter(Boolean).join('; '),
      (contact.locations ?? []).find((location: any) => location.is_primary)?.location_name || '',
      contact.created_at,
    ]);

    return [headers, ...rows]
      .map((row) => row.map((field) => `"${String(field || '').replace(/"/g, '""')}"`).join(','))
      .join('\n');
  }

  private applyContactFilters(query: Knex.QueryBuilder, filters: ContactFilterData, knex: Knex, tenant: string): Knex.QueryBuilder {
    const scopedDb = tenantDb(knex, tenant);
    Object.entries(filters).forEach(([key, value]) => {
      if (value === undefined || value === null) return;

      switch (key) {
        case 'full_name':
          query.whereILike('c.full_name', `%${value}%`);
          break;
        case 'email':
          query.where((subQuery) => {
            applyEmailSearchClause(subQuery, knex, tenant, String(value), 'c');
          });
          break;
        case 'phone_number': {
          const normalizedDigits = normalizePhoneForSearch(String(value));
          query.where((subQuery) => {
            subQuery.whereExists(
              scopedDb.subquery('contact_phone_numbers as cpn_filter')
                .select(knex.raw('1'))
                .whereRaw('cpn_filter.contact_name_id = c.contact_name_id')
                .andWhere(function matchPhone() {
                  this.whereILike('cpn_filter.phone_number', `%${value}%`);
                  if (normalizedDigits) {
                    this.orWhere('cpn_filter.normalized_phone_number', 'like', `%${normalizedDigits}%`);
                  }
                })
            );
          });
          break;
        }
        case 'client_id':
          query.where('c.client_id', value);
          break;
        case 'role':
          query.whereILike('c.role', `%${value}%`);
          break;
        case 'is_inactive':
          query.where('c.is_inactive', value);
          break;
        case 'has_client':
          if (value) {
            query.whereNotNull('c.client_id');
          } else {
            query.whereNull('c.client_id');
          }
          break;
        case 'client_name':
          query.whereILike('comp.client_name', `%${value}%`);
          break;
        case 'location_id':
          // Linked in any role, primary or not; tenant carried on both sides of the correlation.
          query.whereExists(
            scopedDb.subquery('contact_locations as cl_filter')
              .select(knex.raw('1'))
              .whereRaw('cl_filter.contact_name_id = c.contact_name_id')
              .andWhere('cl_filter.location_id', value)
          );
          break;
        case 'work_arrangement':
          query.where('c.work_arrangement', value);
          break;
        case 'search': {
          const normalizedDigits = normalizePhoneForSearch(String(value));
          query.where((subQuery) => {
            subQuery
              .whereILike('c.full_name', `%${value}%`)
              .orWhere(function emailSearch() {
                applyEmailSearchClause(this, knex, tenant, String(value), 'c');
              })
              .orWhereILike('c.role', `%${value}%`)
              .orWhereILike('comp.client_name', `%${value}%`)
              .orWhereExists(
                scopedDb.subquery('contact_phone_numbers as cpn_search')
                  .select(knex.raw('1'))
                  .whereRaw('cpn_search.contact_name_id = c.contact_name_id')
                  .andWhere(function matchPhone() {
                    this.whereILike('cpn_search.phone_number', `%${value}%`);
                    if (normalizedDigits) {
                      this.orWhere('cpn_search.normalized_phone_number', 'like', `%${normalizedDigits}%`);
                    }
                  })
              );
          });
          break;
        }
        case 'created_from':
          query.where('c.created_at', '>=', value);
          break;
        case 'created_to':
          query.where('c.created_at', '<=', value);
          break;
        case 'updated_from':
          query.where('c.updated_at', '>=', value);
          break;
        case 'updated_to':
          query.where('c.updated_at', '<=', value);
          break;
        default:
          break;
      }
    });

    return query;
  }

  private async handleTags(
    contactId: string,
    tags: string[],
    context: ServiceContext,
    trx: Knex.Transaction
  ): Promise<void> {
    const contactTags = () =>
      tenantDb(trx, context.tenant).unscoped(
        'contact_tags',
        'legacy contact tags table is not schema-backed tenant metadata'
      );

    await contactTags()
      .where({ contact_name_id: contactId, tenant: context.tenant })
      .delete();

    if (tags.length === 0) {
      return;
    }

    await contactTags().insert(
      tags.map((tag) => ({
        contact_name_id: contactId,
        tag_name: tag,
        tenant: context.tenant,
        created_at: trx.raw('now()'),
      }))
    );
  }
}
