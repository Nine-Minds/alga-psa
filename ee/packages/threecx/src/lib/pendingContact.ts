import { createContactAs, type ContactCreateActor } from '@alga-psa/shared/models/contactCreateCommand';
import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import {
  EMAIL_PATTERN,
  THREECX_CONTACT_PENDING_ENTITY_TYPE,
  buildFullName,
  buildPhoneNumbers,
  queueRowsQuery,
} from './contacts';

export interface ThreecxCompletePendingContactInput {
  pendingId: string;
  firstName: string;
  lastName: string;
  email: string;
  number: string;
  clientId: string | null;
}

/**
 * Operator completion of a pending 3CX contact. Unlike the credential-authenticated CRM webhook
 * (`createContactFromThreecx`), an admin chooses the client here, so the contact is created as that signed-in
 * user through the one create command (RBAC `contact:create`, record-create scope on the chosen client,
 * scope-projected duplicate check, the single `contact.created`). The create and the pending-row delete share
 * one transaction: a refusal leaves the pending row in place.
 */
export async function completeThreecxPendingContact(
  tenantId: string,
  actor: ContactCreateActor,
  input: ThreecxCompletePendingContactInput,
): Promise<{ contactId: string }> {
  const email = input.email.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(email)) {
    throw new Error('VALIDATION_ERROR: Please enter a valid email address');
  }

  const { knex } = await createTenantKnex(tenantId);
  const pending = await queueRowsQuery(tenantDb(knex, tenantId), THREECX_CONTACT_PENDING_ENTITY_TYPE)
    .where({ alga_entity_id: input.pendingId })
    .first('alga_entity_id');
  if (!pending) {
    throw new Error('NOT_FOUND: The pending 3CX contact no longer exists');
  }

  const number = input.number.trim();
  return withTransaction(tenantId, async (trx) => {
    const created = await createContactAs(trx, {
      tenant: tenantId,
      actor,
      input: {
        full_name: buildFullName(input.firstName.trim(), input.lastName.trim(), [number, email]),
        email,
        phone_numbers: buildPhoneNumbers(number),
        client_id: input.clientId ?? undefined,
      },
    });

    await queueRowsQuery(tenantDb(trx, tenantId), THREECX_CONTACT_PENDING_ENTITY_TYPE)
      .where({ alga_entity_id: input.pendingId })
      .delete();

    return { contactId: created.contact_name_id };
  });
}
