'use server';

import { canWriteClientBilling, projectClientsForSubject } from '@alga-psa/auth/lib/clientBillingProjection';
import { withAuth } from '@alga-psa/auth';
import { hasPermission } from '@alga-psa/auth/rbac';
import { createClientScopeContext } from '@alga-psa/authorization/clientScopeAuthorization';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  createClientWithDefaults,
  type CreateClientWithDefaultsData,
} from '@alga-psa/shared/models/clientCreation';
import {
  findOrCreateContactAs,
  isContactEmailInUseError,
  type ContactCreateActor,
} from '@alga-psa/shared/models/contactCreateCommand';
import {
  buildClientCreatedPayload,
} from '@alga-psa/workflow-streams';
import { ContactModel } from '@alga-psa/shared/models/contactModel';
import { publishWorkflowEvent } from '@alga-psa/event-bus/publishers';
import type { IClient, IContact } from '@alga-psa/types';
import type { Knex } from 'knex';
import {
  actionError,
  type ActionMessageError,
} from '@alga-psa/ui/lib/errorHandling';

function maybeUserActor(currentUser: unknown) {
  const userId = (currentUser as { user_id?: string } | undefined)?.user_id;
  if (typeof userId !== 'string' || !userId) return undefined;
  return { actorType: 'USER' as const, actorUserId: userId };
}

function extractNameFromEmail(email: string): string {
  const localPart = email.split('@')[0];
  return localPart
    .replace(/[._-]/g, ' ')
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

function buildDefaultPhoneNumbers(phone?: string) {
  const trimmedPhone = phone?.trim();
  if (!trimmedPhone) {
    return [];
  }

  return [{
    phone_number: trimmedPhone,
    canonical_type: 'work' as const,
    is_default: true,
    display_order: 0,
  }];
}

async function getClientNameById(
  trx: Knex.Transaction,
  tenant: string,
  clientId: string | null | undefined
): Promise<string> {
  if (!clientId) {
    return '';
  }

  const client = await tenantDb(trx, tenant).table('clients')
    .select('client_name')
    .where({ client_id: clientId })
    .first<{ client_name?: string | null }>();

  return client?.client_name ?? '';
}

export const getIntegrationClients = withAuth(async (
  user,
  { tenant },
  includeInactive: boolean = true
): Promise<IClient[]> => {
  const { knex } = await createTenantKnex();

  const clients = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const query = tenantDb(trx, tenant).table('clients')
      .select('*')
      .orderBy('client_name', 'asc');

    if (!includeInactive) {
      query.andWhere({ is_inactive: false });
    }

    return query;
  }) as unknown as IClient[];
  return projectClientsForSubject(user, clients);
});

export const getIntegrationContacts = withAuth(async (
  _user,
  { tenant },
  includeInactive: boolean = false
): Promise<IContact[]> => {
  const { knex } = await createTenantKnex();

  return withTransaction(knex, async (trx: Knex.Transaction) => {
    const query = tenantDb(trx, tenant).table('contacts')
      .select('*')
      .orderBy('full_name', 'asc');

    if (!includeInactive) {
      query.andWhere(function activeOnly(this: Knex.QueryBuilder) {
        this.where('is_inactive', false).orWhereNull('is_inactive');
      });
    }

    return query;
  }) as unknown as IContact[];
});

export const findIntegrationContactByEmailAddress = withAuth(async (
  user,
  { tenant },
  email: string
): Promise<(IContact & { client_name?: string | null }) | null> => {
  if (!(await hasPermission(user as any, 'contact', 'read'))) {
    throw new Error('Permission denied: Cannot read contacts');
  }

  const { knex } = await createTenantKnex();

  const contact = await withTransaction(knex, async (trx: Knex.Transaction) => {
    const baseContact = await ContactModel.getContactByEmail(email, tenant, trx);

    if (!baseContact) {
      return null;
    }

    // LEVERAGE: pattern scoped-email-lookup — find by email, then return null unless the contact is in the caller's read scope.
    const scope = await createClientScopeContext(trx, tenant, user);
    if (!(await scope.permits('contact', baseContact.contact_name_id))) {
      return null;
    }

    return {
      ...baseContact,
      client_name: await getClientNameById(trx, tenant, baseContact.client_id),
    };
  });

  return (contact ?? null) as (IContact & { client_name?: string | null }) | null;
});

export const createOrFindIntegrationContactByEmail = withAuth(async (
  user,
  { tenant },
  input: {
    email: string;
    name?: string;
    clientId: string;
    phone?: string;
    title?: string;
  }
): Promise<{ contact: IContact & { client_name: string }; isNew: boolean } | ActionMessageError> => {
  const { knex } = await createTenantKnex();

  try {
    // RBAC `contact:create`, client scope, the scope-projected duplicate check and the contact-created event
    // all live in the shared create command; this path adds no gate of its own.
    return await withTransaction(knex, (trx: Knex.Transaction) => findOrCreateContactAs(trx, {
      tenant,
      actor: user as ContactCreateActor,
      input: {
        full_name: input.name || extractNameFromEmail(input.email),
        email: input.email.toLowerCase(),
        client_id: input.clientId,
        phone_numbers: buildDefaultPhoneNumbers(input.phone),
        role: input.title,
        is_inactive: false,
      },
    }));
  } catch (error) {
    const refusal = mapContactCreateRefusal(error);
    if (refusal) return refusal;
    throw error;
  }
});

/** Maps the create command's refusals to the action's user-safe error. Returns null for anything else. */
function mapContactCreateRefusal(error: unknown): ActionMessageError | null {
  if (isContactEmailInUseError(error)) {
    return actionError(
      'This email is already associated with another client',
      'msp/integrations:errors.clientLookup.emailOnAnotherClient',
    );
  }
  const message = error instanceof Error ? error.message : '';
  // RBAC and record-create (client scope) refusals both read "Permission denied: Cannot ...".
  if (message.startsWith('Permission denied')) return permissionDeniedError();
  if (message.includes('without a client assignment')) {
    return actionError(
      'A contact with this email address already exists in the system without a client assignment',
      'msp/integrations:errors.clientLookup.contactWithoutClient',
    );
  }
  const named = /^EMAIL_EXISTS: This email is already associated with (.+)$/.exec(message);
  if (named) {
    const clientName = named[1];
    // The command only reaches this branch for a holder the caller may read. It has no client name to give
    // when the client row is missing and says "another client" instead.
    return clientName === 'another client'
      ? actionError(
          'This email is already associated with another client',
          'msp/integrations:errors.clientLookup.emailOnAnotherClient',
        )
      : actionError(
          `This email is already associated with ${clientName}`,
          'msp/integrations:errors.clientLookup.emailOnAnotherClientNamed',
          { clientName },
        );
  }
  return null;
}

function permissionDeniedError(): ActionMessageError {
  return actionError(
    'You do not have permission to create contacts for this client',
    'msp/integrations:errors.clientLookup.permissionDenied',
  );
}

export const createIntegrationClient = withAuth(async (
  user,
  { tenant },
  client: Pick<IClient, 'client_name' | 'url' | 'properties' | 'is_inactive' | 'client_type' | 'account_manager_id'>
): Promise<{ success: true; data: IClient } | { success: false; error: string }> => {
  const canCreate = await hasPermission(user as any, 'client', 'create');
  if (!canCreate) {
    return { success: false, error: 'Permission denied: Cannot create clients' };
  }

  const { knex } = await createTenantKnex();

  // Client creation with an invoice layout requires an MSP user with billing:update. Checked before the layout lookup.
  // The parameter type omits the field, but a server action receives whatever object is sent.
  if (
    (client as CreateClientWithDefaultsData).invoice_template_id
    && !(user.user_type === 'internal' && await canWriteClientBilling(user, knex))
  ) {
    return { success: false, error: 'Permission denied: Cannot set a client invoice layout without billing:update' };
  }

  try {
    // The shared creation seam owns the website/url sync and every default a
    // client needs — default billing profile, default contract, tax settings
    // and the tenant's currency. This path previously created clients with
    // none of them, which prod migration 20261023002700 had to repair.
    const createdClient = await withTransaction(knex, async (trx: Knex.Transaction) =>
      createClientWithDefaults(trx, tenant, client as CreateClientWithDefaultsData)
    );

    if (!createdClient) {
      return {
        success: false,
        error: 'Client could not be created. Please try again.'
      };
    }

    const createdAt = createdClient.created_at ?? new Date().toISOString();
    const status =
      (createdClient as any)?.properties?.status ??
      (createdClient.is_inactive ? 'inactive' : 'active');

    await publishWorkflowEvent({
      eventType: 'CLIENT_CREATED',
      payload: buildClientCreatedPayload({
        clientId: createdClient.client_id,
        clientName: createdClient.client_name,
        createdByUserId: (user as { user_id?: string } | undefined)?.user_id,
        createdAt,
        status,
      }),
      ctx: {
        tenantId: tenant,
        occurredAt: createdAt,
        actor: maybeUserActor(user),
      },
      idempotencyKey: `client_created:${createdClient.client_id}`,
    });

    return { success: true, data: createdClient };
  } catch (error: any) {
    if (error.code === '23505') {
      if (error.constraint && error.constraint.includes('clients_tenant_client_name_unique')) {
        return { success: false, error: `A client with the name "${client.client_name}" already exists. Please choose a different name.` };
      }
      return { success: false, error: 'A client with these details already exists. Please check the client name.' };
    }

    if (error.code === '23514') {
      return { success: false, error: 'Invalid data provided. Please check all fields and try again.' };
    }

    if (error.code === '23503') {
      return { success: false, error: 'Referenced data not found. Please check account manager selection.' };
    }

    throw error;
  }
});
