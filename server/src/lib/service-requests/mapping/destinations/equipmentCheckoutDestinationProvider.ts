import { tenantDb } from '@alga-psa/db';
import { checkOut } from '@alga-psa/shared/models/assetCheckoutModel';
import { formatEquipmentRef, parseEquipmentRef } from '@alga-psa/ui/form-fields';
import type {
  ApplyFieldResult,
  MappingApplyFieldContext,
  MappingDestinationProvider,
  MappingResolveContext,
  MappingTargetField,
  ResolveTargetResult,
} from '../types';
import { coerceToString } from '../coercion';
import { readEquipmentNames } from '../../formSchema';
import { isEquipmentFieldEnabled, resolveEquipmentRequest } from '../../equipmentField';

/**
 * "Check out to requester" (plan 2026-11-09-asset-checkout-parity, S41 / F066 / PRD H4).
 *
 * Maps an Equipment answer to the checkout engine's `checkOut` with `requested: true`,
 * `source: 'request'` and the requester contact as holder. The engine is the only writer of
 * checkouts; nothing here touches the table. The request holds nothing and moves no stock until
 * an approver opens it through the existing approve path; rejecting it leaves the item available.
 *
 * Resolution is where a submission fails clearly, before anything is written. Every one of these
 * is re-checked now, not trusted from the form the requester saw:
 * - the submission has no requester contact, or the contact belongs to a different client,
 * - the answer is not a well-formed item reference, or `asset-checkout` is off for the tenant,
 * - the item is gone, belongs to another client, is no longer requestable, or is no longer available.
 */

const CHECKOUT_PERMISSION = { resource: 'asset', action: 'update' } as const;

export const EQUIPMENT_CHECKOUT_DESTINATION_KIND = 'equipment_checkout';
export const EQUIPMENT_CHECKOUT_TARGET_FIELD = 'check_out_to_requester';

const TARGET_FIELD: MappingTargetField = {
  fieldKey: EQUIPMENT_CHECKOUT_TARGET_FIELD,
  displayLabel: 'Check out to requester',
  dataType: 'reference',
  coerce: coerceToString,
  validate: (value) =>
    parseEquipmentRef(value)
      ? { ok: true }
      : { ok: false, error: 'Answer is not an asset or product from an Equipment field' },
  requiredPermission: CHECKOUT_PERMISSION,
};

/** The checkout note that ties a request-source checkout to the submission that filed it. */
const requestNote = (submissionId: string) => `Service request ${submissionId}`;

/**
 * The outstanding request-source checkout that makes applying this answer a no-op.
 * An asset can be held only once, so any open or requested one of it for this contact counts.
 * Products are counted stock: a contact may ask again for another unit, so only a re-run of
 * the same submission is a duplicate.
 */
async function findExistingRequest(
  knex: MappingResolveContext['knex'],
  tenant: string,
  ref: { kind: string; id: string },
  contactId: string,
  submissionId: string,
) {
  const query = tenantDb(knex, tenant)
    .table('checkouts')
    .where({
      item_kind: ref.kind,
      item_id: ref.id,
      holder_kind: 'contact',
      holder_id: contactId,
      source: 'request',
    })
    .whereIn('state', ['requested', 'open'])
    .whereNull('checked_in_at');
  if (ref.kind === 'product') {
    query.andWhere('checkout_note', requestNote(submissionId));
  }
  return query.first('checkout_id', 'state');
}

const fail = (
  errorCode: NonNullable<ResolveTargetResult['errorCode']>,
  errorDetail: string,
): ResolveTargetResult => ({ ok: false, errorCode, errorDetail });

async function resolveEquipmentCheckout(ctx: MappingResolveContext): Promise<ResolveTargetResult> {
  const { knex, tenant, submission, rule } = ctx;

  if (!(await isEquipmentFieldEnabled(tenant))) {
    return fail('failed_validation', 'Equipment checkout requests are not enabled for this tenant');
  }
  if (!submission.contactId) {
    return fail('failed_validation', 'The request has no requester contact to check equipment out to');
  }

  const contact = (await tenantDb(knex, tenant)
    .table('contacts')
    .where({ contact_name_id: submission.contactId })
    .first('contact_name_id', 'client_id')) as { contact_name_id: string; client_id: string | null } | undefined;
  if (!contact) {
    return fail('failed_validation', 'The requester contact was not found');
  }
  if (contact.client_id !== submission.clientId) {
    return fail('failed_validation', 'The requester contact belongs to a different client than the request');
  }

  const answer = submission.submittedPayload[rule.questionKey];

  // A re-run of the mapping finds its own earlier request; that is not an unavailable item.
  const answerRef = parseEquipmentRef(answer);
  if (answerRef && (await findExistingRequest(knex, tenant, answerRef, contact.contact_name_id, submission.submissionId))) {
    const recorded = readEquipmentNames(submission.submittedPayload)[formatEquipmentRef(answerRef)];
    // `resolved_target_ref` is a uuid column: the target is the item id, its kind comes from the answer.
    return { ok: true, targetRef: answerRef.id, targetDisplay: recorded ?? '' };
  }

  const resolved = await resolveEquipmentRequest(knex, tenant, submission.clientId, answer);
  if (resolved.ok === false) {
    return fail('failed_validation', resolved.detail);
  }
  return {
    ok: true,
    targetRef: resolved.id,
    targetDisplay: resolved.name,
  };
}

export const equipmentCheckoutDestinationProvider: MappingDestinationProvider = {
  kind: EQUIPMENT_CHECKOUT_DESTINATION_KIND,
  displayName: 'Check out to requester',

  listTargetFields(): MappingTargetField[] {
    return [TARGET_FIELD];
  },

  getTargetField(fieldKey: string): MappingTargetField | undefined {
    return fieldKey === EQUIPMENT_CHECKOUT_TARGET_FIELD ? TARGET_FIELD : undefined;
  },

  resolveTarget: resolveEquipmentCheckout,

  async applyField(ctx: MappingApplyFieldContext): Promise<ApplyFieldResult> {
    const { knex, tenant, submission, rule, targetRef, targetDisplay, dryRun, actorUserId } = ctx;
    const ref = parseEquipmentRef(submission.submittedPayload[rule.questionKey]);
    const contactId = submission.contactId;
    if (!ref || ref.id !== targetRef.toLowerCase() || !contactId) {
      throw new Error('Equipment checkout target is not valid');
    }

    // Shown as-is in the mapping results table, so it is the item's name, never an id.
    const afterValue = targetDisplay;

    // A re-run of the mapping must not file the same request twice.
    const existing = await findExistingRequest(knex, tenant, ref, contactId, submission.submissionId);
    if (existing) {
      return {
        status: 'skipped_no_change',
        beforeValue: existing.state,
        afterValue,
      };
    }

    if (dryRun) {
      return { status: 'applied', beforeValue: null, afterValue };
    }

    // Product requests draw from the client's own pool; resolveTarget already picked the best one
    // and the engine locks and re-checks stock when the request is approved.
    let stockLocationId: string | null = null;
    if (ref.kind === 'product') {
      const resolved = await resolveEquipmentRequest(knex, tenant, submission.clientId, formatEquipmentRef(ref));
      stockLocationId = resolved.ok ? resolved.stockLocationId : null;
    }

    await checkOut(
      knex,
      tenant,
      { kind: ref.kind, id: ref.id },
      { kind: 'contact', id: contactId },
      {
        actorUserId,
        requested: true,
        requestedByUserId: submission.requesterUserId ?? actorUserId,
        source: 'request',
        quantity: 1,
        stockLocationId,
        note: requestNote(submission.submissionId),
      },
    );

    return {
      status: 'applied',
      beforeValue: null,
      afterValue,
    };
  },
};
