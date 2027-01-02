import { createTenantKnex, tenantDb, withTransaction } from '@alga-psa/db';
import type { InvoiceStatus } from '@alga-psa/types';

import { registerAction, type InboundActionDefinition } from '@alga-psa/shared/inboundWebhooks/actions/registry';
import { lookupAlgaEntityByExternalId } from '@alga-psa/shared/inboundWebhooks/externalEntityMappings';
import { findLinkedReopenRefusal, findLinkedVoidRefusal } from '../lib/algapayLinkedRecords';
import { findLocalVoidBlocker, voidInvoiceLocally, type VoidableInvoiceRow } from '../lib/invoiceVoidCore';
import { hasAppliedRefundCredit } from '../lib/refundCreditApplication';
import { findInvoiceExportInProgress } from '../services/accountingSync/invoiceExportGuards';
import { settlePrepaidReplenishmentInvoice } from '../services/prepaidReplenishmentSettlement';
import {
  guardAlgaPayDelegatedInvoiceMutationInTx,
  isAlgaPayDelegationBlockedError,
  isAlgaPayDelegationGuardBlocked,
} from '../services/algapay/delegationMutationGuard';

interface MarkInvoicePaidByExternalIdMappedValues extends Record<string, unknown> {
  external_id: string;
  paid_at?: string;
  payment_reference?: string;
}

interface UpdateInvoiceStatusByExternalIdMappedValues extends Record<string, unknown> {
  external_id: string;
  status: InvoiceStatus;
}

const invoiceStatusValues: InvoiceStatus[] = [
  'draft',
  'sent',
  'paid',
  'overdue',
  'cancelled',
  'pending',
  'prepayment',
  'partially_applied',
];

const markInvoicePaidByExternalIdAction: InboundActionDefinition<MarkInvoicePaidByExternalIdMappedValues> = {
  name: 'markInvoicePaidByExternalId',
  entityType: 'invoice',
  displayName: 'Mark Invoice Paid by External ID',
  description: 'Mark a mapped invoice as paid using the webhook-scoped external ID.',
  targetFields: [
    { name: 'external_id', type: 'string', required: true, description: 'External invoice identifier to resolve' },
    { name: 'paid_at', type: 'string', required: false, description: 'Payment timestamp' },
    { name: 'payment_reference', type: 'string', required: false, description: 'External payment reference' },
  ],
  async handle(ctx, mappedValues) {
    const result = await updateMappedInvoice(ctx.tenant, ctx.webhookSlug, mappedValues.external_id, {
      status: 'paid',
      custom_fields_patch: {
        inbound_webhook_paid_at: mappedValues.paid_at ?? new Date().toISOString(),
        inbound_webhook_payment_reference: mappedValues.payment_reference ?? null,
        inbound_webhook_delivery_id: ctx.deliveryId,
      },
    });

    if (!result) {
      return lookupMiss(ctx.webhookSlug, mappedValues.external_id);
    }
    if ('blocked' in result) {
      return {
        success: false,
        entityType: 'invoice',
        entityId: result.invoice_id,
        externalId: mappedValues.external_id,
        message: result.error,
      };
    }

    return {
      success: true,
      entityType: 'invoice',
      entityId: result.invoice_id,
      externalId: mappedValues.external_id,
      metadata: {
        status: result.status,
      },
    };
  },
};

const updateInvoiceStatusByExternalIdAction: InboundActionDefinition<UpdateInvoiceStatusByExternalIdMappedValues> = {
  name: 'updateInvoiceStatusByExternalId',
  entityType: 'invoice',
  displayName: 'Update Invoice Status by External ID',
  description: 'Update a mapped invoice status using the webhook-scoped external ID.',
  targetFields: [
    { name: 'external_id', type: 'string', required: true, description: 'External invoice identifier to resolve' },
    {
      name: 'status',
      type: 'enum',
      required: true,
      description: 'Target invoice status',
      enumValues: invoiceStatusValues,
    },
  ],
  async handle(ctx, mappedValues) {
    const result = await updateMappedInvoice(ctx.tenant, ctx.webhookSlug, mappedValues.external_id, {
      status: mappedValues.status,
      custom_fields_patch: {
        inbound_webhook_status_delivery_id: ctx.deliveryId,
        // No payment row is written, so this is the only date AR can settle it on.
        ...(mappedValues.status === 'paid' ? { inbound_webhook_paid_at: new Date().toISOString() } : {}),
      },
    });

    if (!result) {
      return lookupMiss(ctx.webhookSlug, mappedValues.external_id);
    }
    if ('blocked' in result) {
      return {
        success: false,
        entityType: 'invoice',
        entityId: result.invoice_id,
        externalId: mappedValues.external_id,
        message: result.error,
      };
    }

    return {
      success: true,
      entityType: 'invoice',
      entityId: result.invoice_id,
      externalId: mappedValues.external_id,
      metadata: {
        status: result.status,
      },
    };
  },
};

registerAction(markInvoicePaidByExternalIdAction);
registerAction(updateInvoiceStatusByExternalIdAction);

export const invoiceInboundActions = [markInvoicePaidByExternalIdAction, updateInvoiceStatusByExternalIdAction];

type MappedInvoiceUpdate =
  | { invoice_id: string; status: string }
  | { blocked: true; invoice_id: string; error: string }
  | null;

async function updateMappedInvoice(
  tenant: string,
  webhookSlug: string,
  externalId: string,
  input: { status: InvoiceStatus; custom_fields_patch: Record<string, unknown> },
): Promise<MappedInvoiceUpdate> {
  const { knex } = await createTenantKnex(tenant);
  let mappedInvoiceId = '';

  return withTransaction(knex, async (trx): Promise<MappedInvoiceUpdate> => {
    const lookup = await lookupAlgaEntityByExternalId(tenant, webhookSlug, 'invoice', externalId, { knex: trx });
    if (!lookup) {
      return null;
    }

    mappedInvoiceId = lookup.algaEntityId;
    const db = tenantDb(trx, tenant);
    const current = await db.table('invoices')
      .where({ invoice_id: lookup.algaEntityId })
      .forUpdate()
      .first<VoidableInvoiceRow & {
        status: string;
        total_amount: number | null;
        credit_applied: number | null;
        custom_fields: Record<string, unknown> | null;
      }>();

    if (!current) {
      return null;
    }

    if (current.status === input.status) {
      if (input.status === 'paid') {
        // Replayed mapped updates are also settlement opportunities when an
        // earlier callback committed the invoice status but not the derived
        // replenishment entitlement/lock transition.
        await settlePrepaidReplenishmentInvoice(trx, tenant, lookup.algaEntityId);
      }
      return current;
    }

    // Writing these statuses is a void or an unfinalize by another name.
    if (input.status === 'cancelled' || input.status === 'draft') {
      const linkedRefusal = input.status === 'cancelled'
        ? await findLinkedVoidRefusal(trx, tenant, lookup.algaEntityId)
        : await findLinkedReopenRefusal(trx, tenant, lookup.algaEntityId);
      if (linkedRefusal) {
        return { blocked: true, invoice_id: lookup.algaEntityId, error: linkedRefusal.message };
      }
    }

    if (input.status === 'paid') {
      const totalAmount = Number(current.total_amount ?? 0);
      const creditApplied = Number(current.credit_applied ?? 0);
      const outsideAmount = Math.max(0, totalAmount - creditApplied);
      await guardAlgaPayDelegatedInvoiceMutationInTx({
        trx,
        tenant,
        invoiceId: lookup.algaEntityId,
        mutationKind: 'outside_payment',
        totalAmount,
        creditApplied,
        totalPaid: outsideAmount,
        outsidePayment: {
          method: 'inbound_webhook',
          amountMinor: outsideAmount,
        },
        reason: 'inbound_webhook_paid',
      });
    } else if (input.status === 'cancelled' && await hasAppliedRefundCredit(trx, tenant, lookup.algaEntityId)) {
      // A bare status write would strand the refund credit this invoice drew, so
      // it goes through the shared void, which also runs the delegation guard.
      // Decided on the draw, not the status: a `draft` write leaves it applied.
      const error = await findInvoiceExportInProgress(trx, tenant, lookup.algaEntityId)
        ? 'An accounting export is being prepared for this invoice. Wait for it to finish before voiding it.'
        : (await findLocalVoidBlocker(trx, tenant, current))?.message;
      if (error) {
        return { blocked: true, invoice_id: lookup.algaEntityId, error };
      }
      const voided = await voidInvoiceLocally(trx, tenant, {
        invoice: current,
        lockedInvoice: current,
        reason: 'Cancelled by inbound webhook',
        actorUserId: null,
        now: new Date().toISOString(),
        transactionMetadata: { source: 'inbound_webhook', webhook_slug: webhookSlug },
      });
      if (voided.ok === false) {
        return { blocked: true, invoice_id: lookup.algaEntityId, error: voided.error };
      }
    } else {
      const guard = await guardAlgaPayDelegatedInvoiceMutationInTx({
        trx,
        tenant,
        invoiceId: lookup.algaEntityId,
        mutationKind: 'status_change',
        targetStatus: input.status,
        reason: `inbound_webhook_status_${input.status}`,
      });
      if (isAlgaPayDelegationGuardBlocked(guard)) {
        return { blocked: true, invoice_id: lookup.algaEntityId, error: guard.message };
      }
    }

    const [updated] = await db.table('invoices')
      .where({ invoice_id: lookup.algaEntityId })
      .update({
        status: input.status,
        custom_fields: {
          ...(current.custom_fields ?? {}),
          ...input.custom_fields_patch,
        },
        updated_at: trx.fn.now(),
      })
      .returning<{ invoice_id: string; status: string }[]>(['invoice_id', 'status']);

    if (input.status === 'paid') {
      await settlePrepaidReplenishmentInvoice(trx, tenant, lookup.algaEntityId);
    }

    return updated ?? null;
  }).catch((error): MappedInvoiceUpdate => {
    // The shared void throws this after writing, so the transaction rolls back first.
    if (!isAlgaPayDelegationBlockedError(error)) throw error;
    return { blocked: true, invoice_id: mappedInvoiceId, error: error.message };
  });
}

function lookupMiss(webhookSlug: string, externalId: string) {
  return {
    success: false,
    entityType: 'invoice',
    externalId,
    message: `lookup_miss: invoice external_id "${externalId}" is not mapped for webhook "${webhookSlug}"`,
  };
}
