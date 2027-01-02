import { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';
import logger from '@alga-psa/core/logger';
import { fromMinorUnits, toMinorUnits } from '@alga-psa/core';
// eslint-disable-next-line custom-rules/no-feature-to-feature-imports -- sync-engine applier bridges billing to the QuickBooks client only for the legacy (no-adapter) path
import { QboClientService } from '@alga-psa/integrations/lib/qbo/qboClientService';
import type { AccountingExportAdapter, AccountingProviderOperations } from '@alga-psa/types';
import type { AccountingSyncCycleStats } from './accountingSync.types';
import type { SyncOperationsRepository } from './syncOperationsRepository';
import type { SyncMappingLedger } from './syncMappingLedger';
import type { SyncExceptionService } from './syncExceptions.types';
import { buildAccountingSettingsHref } from './syncExceptionService';
import { getDepositAccountRef } from './accountingSyncSettings';
import { adapterSupportsOutbound } from './normalizedChange';
import { omitRepresentedOperations } from './adjustmentOperationExportGuard';
import { failUnsupportedOperations } from './unsupportedOperations';

interface DrainDeps {
  knex: Knex;
  tenantId: string;
  adapterType: string;
  targetRealm: string;
  organisationName?: string | null;
  ops: SyncOperationsRepository;
  ledger: SyncMappingLedger;
  exceptions: SyncExceptionService;
  stats: AccountingSyncCycleStats;
  /** Adapter selected for this cycle; gates the outbound operation. */
  adapter?: AccountingExportAdapter;
  heldPayments?: Set<string>;
  allowedOriginals?: Set<string>;
}

interface RecordPaymentPayload {
  invoiceId: string;
  amountCents: number;
  referenceNumber: string;
  provider: string;
  /** ISO currency of the invoice; drives minor-unit scaling. Ops queued before this field existed are 2-digit (USD). */
  currencyCode?: string;
}

/** QBO PaymentRefNum is limited to 21 characters. */
const QBO_PAYMENT_REF_MAX = 21;

function truncateRef(ref: string): string {
  return ref.length > QBO_PAYMENT_REF_MAX ? ref.slice(0, QBO_PAYMENT_REF_MAX) : ref;
}

/**
 * Drain pending record_payment ops.
 *
 * Each op creates a QBO Payment object that links an Alga-originated payment
 * (e.g. Stripe) to the matching QBO Invoice and Customer. Writing the mapping
 * row at push time causes the next CDC poll's echo-suppression to treat the
 * returned payment as a known no-op (unchanged sync_token path in paymentApplier).
 */
export async function drainRecordPaymentOps(deps: DrainDeps): Promise<void> {
  const queued = await deps.ops.listPending(deps.tenantId, deps.adapterType, {
    operation: 'record_payment',
    targetRealm: deps.targetRealm
  });

  const pending = await omitRepresentedOperations(deps.knex, deps.tenantId, deps.ops,
    queued.filter(op => !deps.heldPayments?.has(op.alga_entity_id) &&
      (!op.payload?.adjustmentPrerequisiteOrganisation || deps.allowedOriginals?.has(op.op_id))));

  if (pending.length === 0) {
    return;
  }

  // ── Capability gate ──────────────────────────────────────────────────────
  // An adapter that cannot push payments (e.g. Xero, for now) must produce an
  // observable terminal outcome rather than silently retrying or — worse —
  // dispatching through another provider's client.
  if (!adapterSupportsOutbound(deps.adapter, deps.adapterType, 'payment')) {
    await failUnsupportedOperations(deps, pending.filter(op => !deps.allowedOriginals?.has(op.op_id)), {
      entityType: 'invoice_payment',
      operationLabel: 'payment push',
      providerLabel: deps.adapterType === 'xero' ? 'Xero' : deps.adapterType
    });
    return;
  }

  const providerOps: AccountingProviderOperations | null = deps.adapter?.providerOperations
    ? await deps.adapter.providerOperations(deps.tenantId, deps.targetRealm)
    : null;
  const providerLabel = deps.adapterType === 'xero' ? 'Xero' : 'QuickBooks';

  // Only the QBO adapter may use the legacy direct-client path. A non-QBO
  // adapter without providerOperations must never fall back to QboClientService.
  if (!providerOps && deps.adapterType !== 'quickbooks_online') {
    await failUnsupportedOperations(deps, pending.filter(op => !deps.allowedOriginals?.has(op.op_id)), {
      entityType: 'invoice_payment',
      operationLabel: 'payment push',
      providerLabel
    });
    return;
  }

  let qboClient: QboClientService | null = null;
  if (!providerOps) {
    try {
      qboClient = await QboClientService.create(deps.tenantId, deps.targetRealm);
    } catch (error) {
      logger.warn('[paymentPushApplier] Cannot create QBO client; leaving record_payment ops pending', {
        tenantId: deps.tenantId,
        targetRealm: deps.targetRealm,
        error: error instanceof Error ? error.message : error
      });
      return;
    }
  }

  const depositAccountRef = await getDepositAccountRef(deps.knex, deps.tenantId);

  for (const op of pending) {
    const payload = op.payload as unknown as RecordPaymentPayload | null;
    if (!payload?.invoiceId || !payload?.amountCents || !payload?.referenceNumber) {
      logger.warn('[paymentPushApplier] record_payment op missing payload fields', {
        opId: op.op_id,
        tenantId: deps.tenantId
      });
      await deps.ops.markFailed(deps.tenantId, op.op_id, 'Missing payload fields');
      deps.stats.opsFailed += 1;
      continue;
    }

    const paymentId = op.alga_entity_id;

    // ── Idempotency: skip if payment mapping already exists ──────────────
    // This covers both already-pushed payments and the pulled-payment case
    // (inbound applier wrote the mapping row before this drain ran).
    const existingMapping = await deps.ledger.findByAlgaId('invoice_payment', paymentId, deps.targetRealm);
    if (existingMapping) {
      logger.debug('[paymentPushApplier] Payment already mapped; marking done', {
        opId: op.op_id,
        paymentId
      });
      await deps.ops.markDone(deps.tenantId, op.op_id);
      deps.stats.opsProcessed += 1;
      continue;
    }

    // ── Resolve invoice mapping (QBO Invoice ID) ─────────────────────────
    // Exact tenant + provider + type + realm match — a mapping in another
    // company or a tombstone never satisfies the lookup.
    const invoiceMapping = await deps.ledger.findByAlgaId('invoice', payload.invoiceId, deps.targetRealm);
    if (!invoiceMapping) {
      const blocked = await deps.ledger.findNonConsumable('invoice', payload.invoiceId, deps.targetRealm);
      const message = blocked
        ? `Cannot push payment: ${blocked.deleted_at
            ? `invoice was unlinked from ${providerLabel}`
            : `invoice maps to a different ${providerLabel} company`}. Relink the invoice mapping to this company first.`
        : `No ${providerLabel} invoice mapping found for invoice ${payload.invoiceId}`;
      logger.warn('[paymentPushApplier] Invoice mapping missing or non-consumable; marking failed', {
        opId: op.op_id,
        invoiceId: payload.invoiceId,
        blocked: Boolean(blocked)
      });
      const nextStatus = await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;
      if (nextStatus === 'skipped') {
        const invMeta = await tenantDb(deps.knex, deps.tenantId)
          .table('invoices')
          .where({ invoice_id: payload.invoiceId })
          .select('invoice_number', 'client_id', 'currency_code')
          .first<{ invoice_number?: string | null; client_id?: string | null; currency_code?: string | null } | undefined>()
          .catch(() => undefined);
        const clientRow = invMeta?.client_id
          ? await tenantDb(deps.knex, deps.tenantId).table('clients').where({ client_id: invMeta.client_id }).first<{ client_name?: string | null } | undefined>('client_name').catch(() => undefined)
          : undefined;
        await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'invoice_payment',
          entityId: paymentId,
          title: `Payment push keeps failing — invoice not mapped in ${providerLabel}`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'payment_push_invoice_unmapped',
            what_happened: message,
            impact: `The Alga payment was not pushed to ${providerLabel}.`,
            next_step: `Link or export the invoice to ${providerLabel} in Accounting settings, then retry the payment push.`,
            alga_payment_id: paymentId,
            payment_reference: payload.referenceNumber,
            alga_invoice_id: payload.invoiceId,
            alga_invoice_number: invMeta?.invoice_number ?? null,
            alga_client_id: invMeta?.client_id ?? null,
            client_name: clientRow?.client_name ?? null,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? invMeta?.currency_code ?? null,
            attempts: op.attempts + 1,
            message,
            details: message,
            realm: deps.targetRealm,
            record_links: {
              client_href: invMeta?.client_id ? `/msp/clients/${encodeURIComponent(invMeta.client_id)}` : null,
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.invoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        deps.stats.exceptionsCreated += 1;
      }
      continue;
    }

    // ── Resolve client/customer mapping (Customer ID) ────────────────────
    // The client_id lives on the invoice row; the customer mapping is keyed by it.
    const invoiceRow = await tenantDb(deps.knex, deps.tenantId).table('invoices')
      .where({ invoice_id: payload.invoiceId })
      .select('client_id', 'invoice_number', 'currency_code')
      .first<{ client_id: string; invoice_number?: string | null; currency_code?: string | null } | undefined>();

    const clientId = invoiceRow?.client_id;
    const customerMapping = clientId
      ? await deps.ledger.findByAlgaId('client', clientId, deps.targetRealm)
      : undefined;

    if (!customerMapping) {
      const message = `No ${providerLabel} customer mapping found for client ${clientId ?? '(unknown)'} on invoice ${invoiceRow?.invoice_number ?? payload.invoiceId}`;
      logger.debug('[paymentPushApplier] Customer mapping missing; marking failed', {
        opId: op.op_id,
        invoiceId: payload.invoiceId,
        clientId
      });
      const nextStatus = await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;
      if (nextStatus === 'skipped') {
        const clientRow = clientId
          ? await tenantDb(deps.knex, deps.tenantId).table('clients').where({ client_id: clientId }).first<{ client_name?: string | null } | undefined>('client_name').catch(() => undefined)
          : undefined;
        await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'invoice_payment',
          entityId: paymentId,
          title: `Payment push keeps failing — customer not mapped in ${providerLabel}`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'payment_push_customer_unmapped',
            what_happened: message,
            impact: `The Alga payment was not pushed to ${providerLabel}.`,
            next_step: `Map the client to a ${providerLabel} customer in Accounting settings, then retry the payment push.`,
            alga_payment_id: paymentId,
            payment_reference: payload.referenceNumber,
            alga_invoice_id: payload.invoiceId,
            alga_invoice_number: invoiceRow?.invoice_number ?? null,
            alga_client_id: clientId ?? null,
            client_name: clientRow?.client_name ?? null,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? invoiceRow?.currency_code ?? null,
            attempts: op.attempts + 1,
            message,
            details: message,
            realm: deps.targetRealm,
            record_links: {
              client_href: clientId ? `/msp/clients/${encodeURIComponent(clientId)}` : null,
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.invoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        deps.stats.exceptionsCreated += 1;
      }
      continue;
    }

    // ── Build and push the payment ───────────────────────────────────────
    const invoiceExternalId = invoiceMapping.external_entity_id;
    const customerId = customerMapping.external_entity_id;

    // ── Revalidate the remote invoice immediately before acting ──────────
    // The mapping is realm-exact, but the remote record itself may be stale
    // (deleted in the provider, or the id retargeted by an out-of-band edit). A
    // payment pushed against a ghost invoice would land as unapplied credit or
    // fail mid-create, so read the invoice first and abort without writing.
    let remoteInvoice: any = null;
    try {
      remoteInvoice = providerOps
        ? await providerOps.readDocument('Invoice', invoiceExternalId)
        : await qboClient!.read<any>('Invoice', invoiceExternalId);
    } catch (error) {
      const readMessage = error instanceof Error ? error.message : `Failed to read ${providerLabel} invoice`;
      logger.warn('[paymentPushApplier] Failed to revalidate remote invoice before payment push', {
        opId: op.op_id,
        invoiceId: payload.invoiceId,
        externalInvoiceId: invoiceExternalId,
        error: readMessage
      });
      const nextStatus = await deps.ops.markFailed(deps.tenantId, op.op_id, readMessage);
      deps.stats.opsFailed += 1;
      if (nextStatus === 'skipped') {
        await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'invoice_payment',
          entityId: paymentId,
          title: `Payment push keeps failing — ${providerLabel} invoice could not be verified`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'payment_push_invoice_verify_failed',
            what_happened: readMessage,
            impact: `The Alga payment was not pushed to ${providerLabel}.`,
            next_step: `Check the ${providerLabel} connection and invoice mapping, then retry sync.`,
            alga_payment_id: paymentId,
            payment_reference: payload.referenceNumber,
            alga_invoice_id: payload.invoiceId,
            alga_invoice_number: invoiceRow?.invoice_number ?? null,
            alga_client_id: clientId ?? null,
            external_invoice_id: invoiceExternalId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? invoiceRow?.currency_code ?? null,
            attempts: op.attempts + 1,
            message: readMessage,
            details: readMessage,
            realm: deps.targetRealm,
            record_links: {
              client_href: clientId ? `/msp/clients/${encodeURIComponent(clientId)}` : null,
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.invoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        deps.stats.exceptionsCreated += 1;
      }
      continue;
    }

    if (!remoteInvoice) {
      const message = `${providerLabel} Invoice ${invoiceExternalId} no longer exists in this company — the payment was not pushed`;
      logger.warn('[paymentPushApplier] Remote invoice missing at push time; marking failed', {
        opId: op.op_id,
        invoiceId: payload.invoiceId,
        externalInvoiceId: invoiceExternalId
      });
      const nextStatus = await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;
      if (nextStatus === 'skipped') {
        await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'invoice_payment',
          entityId: paymentId,
          title: `Payment push blocked — ${providerLabel} invoice is missing`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'payment_push_invoice_missing',
            what_happened: message,
            impact: `The Alga payment was not pushed to ${providerLabel}.`,
            next_step: `Re-link the invoice in Accounting settings, then retry the payment push.`,
            alga_payment_id: paymentId,
            payment_reference: payload.referenceNumber,
            alga_invoice_id: payload.invoiceId,
            alga_invoice_number: invoiceRow?.invoice_number ?? null,
            alga_client_id: clientId ?? null,
            external_invoice_id: invoiceExternalId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? invoiceRow?.currency_code ?? null,
            attempts: op.attempts + 1,
            message,
            details:
              `${message}. Re-link the invoice in the accounting mapping screen, then retry the payment push.`,
            realm: deps.targetRealm,
            record_links: {
              client_href: clientId ? `/msp/clients/${encodeURIComponent(clientId)}` : null,
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.invoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        deps.stats.exceptionsCreated += 1;
      }
      continue;
    }

    const currency = payload.currencyCode ?? 'USD';
    const amountDollars = fromMinorUnits(Math.round(payload.amountCents), 'en-US', currency);

    try {
      if (await deps.ops.markInProgress(deps.tenantId, op.op_id) === false) continue;

      let externalPaymentId: string;
      let syncToken: string;
      let unappliedCents: number | undefined;

      if (providerOps) {
        const result = await providerOps.recordPayment({
          externalInvoiceId: invoiceExternalId,
          externalCustomerId: customerId,
          amountCents: payload.amountCents,
          reference: payload.referenceNumber,
          currency: payload.currencyCode,
          depositAccountRef: depositAccountRef ?? null
        });
        externalPaymentId = result.externalPaymentId;
        syncToken = result.syncToken ?? '0';
        unappliedCents = result.unappliedCents;
      } else {
        const qboPaymentPayload: Record<string, unknown> = {
          CustomerRef: { value: customerId },
          ...(payload.currencyCode ? { CurrencyRef: { value: payload.currencyCode } } : {}),
          TotalAmt: amountDollars,
          PaymentRefNum: truncateRef(payload.referenceNumber),
          PrivateNote: `Alga payment ${payload.referenceNumber}`,
          Line: [
            {
              Amount: amountDollars,
              LinkedTxn: [{ TxnId: invoiceExternalId, TxnType: 'Invoice' }]
            }
          ]
        };
        if (depositAccountRef) {
          qboPaymentPayload.DepositToAccountRef = { value: depositAccountRef.value };
        }

        const createdPayment = await qboClient!.create<any>('Payment', qboPaymentPayload);
        externalPaymentId = createdPayment?.Id ?? createdPayment?.payment?.Id;
        if (!externalPaymentId) {
          throw new Error('QBO Payment response missing Id');
        }
        syncToken = String(createdPayment?.SyncToken ?? createdPayment?.payment?.SyncToken ?? '0');
        const entity = createdPayment?.Id ? createdPayment : createdPayment?.payment;
        const unappliedAmt = Number(entity?.UnappliedAmt ?? 0);
        unappliedCents = Number.isFinite(unappliedAmt) ? toMinorUnits(unappliedAmt, 'en-US', currency) : undefined;
      }

      // Write mapping row. The sync_token stored here is what paymentApplier
      // compares against the polled change's syncToken — an exact match = echo.
      await deps.ledger.insert({
        algaEntityType: 'invoice_payment',
        algaEntityId: paymentId,
        externalEntityId: externalPaymentId,
        targetRealm: deps.targetRealm,
        syncStatus: 'synced',
        metadata: {
          sync_token: syncToken,
          allocations: [
            {
              invoiceId: payload.invoiceId,
              externalInvoiceId: invoiceExternalId,
              amountCents: payload.amountCents,
              algaPaymentId: paymentId
            }
          ],
          pushed: true,
          origin: payload.provider,
          reference: payload.referenceNumber
        }
      });

      await deps.ops.markDone(deps.tenantId, op.op_id);
      deps.stats.opsProcessed += 1;

      logger.info('[paymentPushApplier] Payment pushed to accounting provider', {
        tenantId: deps.tenantId,
        paymentId,
        externalPaymentId,
        invoiceId: payload.invoiceId,
        amountDollars
      });

      // ── Detect a silently-unapplied payment ────────────────────────────
      // When the linked invoice has no open balance on the provider side, the
      // provider accepts the create but drops the application line and books
      // the full amount as unapplied customer credit. The money landed (op
      // stays done), but a bookkeeper has to reapply it — surface that.
      if (unappliedCents !== undefined && unappliedCents > 0) {
        const result = await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_unmapped_payment',
          entityType: 'invoice_payment',
          entityId: paymentId,
          title: `Pushed payment was not applied to its invoice in ${providerLabel}`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'pushed_payment_unapplied',
            what_happened:
              `${providerLabel} accepted the payment (${providerLabel} Payment ID: ${externalPaymentId}) ` +
              `but recorded it as unapplied customer credit because ${providerLabel} Invoice ID ${invoiceExternalId} had no open balance.`,
            impact: `The payment exists in ${providerLabel} as unapplied credit instead of settling the invoice.`,
            next_step: `Open ${providerLabel} to apply or refund the unapplied credit, then resolve this task.`,
            reason: 'pushed_payment_unapplied',
            alga_payment_id: paymentId,
            payment_reference: payload.referenceNumber,
            alga_invoice_id: payload.invoiceId,
            alga_invoice_number: invoiceRow?.invoice_number ?? null,
            alga_client_id: clientId ?? null,
            external_payment_id: externalPaymentId,
            external_invoice_id: invoiceExternalId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? invoiceRow?.currency_code ?? null,
            unapplied_amount_cents: unappliedCents,
            ...(providerOps ? {} : { unapplied_amount: fromMinorUnits(unappliedCents, 'en-US', currency) }),
            message:
              `${providerLabel} accepted the payment but recorded it as unapplied customer credit — ` +
              `the linked invoice had no open balance. Apply or refund the credit in ${providerLabel}.`,
            details:
              `Payment ${externalPaymentId} for invoice ${invoiceExternalId}: ` +
              `unapplied=${unappliedCents} cents`,
            realm: deps.targetRealm,
            record_links: {
              client_href: clientId ? `/msp/clients/${encodeURIComponent(clientId)}` : null,
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.invoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        if (result.created) {
          deps.stats.exceptionsCreated += 1;
        }
        logger.warn('[paymentPushApplier] Pushed payment landed unapplied', {
          tenantId: deps.tenantId,
          paymentId,
          externalPaymentId,
          invoiceId: payload.invoiceId,
          unappliedCents
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : `${providerLabel} payment creation failed`;
      logger.warn('[paymentPushApplier] Failed to create QBO Payment', {
        opId: op.op_id,
        tenantId: deps.tenantId,
        error: message
      });
      const nextStatus = await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;

      if (nextStatus === 'skipped') {
        await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'invoice_payment',
          entityId: paymentId,
          title: `Payment push keeps failing in ${providerLabel}`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'payment_push_failed',
            what_happened: message,
            impact: `The Alga payment could not be pushed to ${providerLabel} after ${op.attempts + 1} attempts.`,
            next_step: `Review the error details and ${providerLabel} settings, then retry sync.`,
            alga_payment_id: paymentId,
            payment_reference: payload.referenceNumber,
            alga_invoice_id: payload.invoiceId,
            alga_invoice_number: invoiceRow?.invoice_number ?? null,
            alga_client_id: clientId ?? null,
            external_invoice_id: invoiceExternalId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? invoiceRow?.currency_code ?? null,
            attempts: op.attempts + 1,
            message,
            details: message,
            realm: deps.targetRealm,
            record_links: {
              client_href: clientId ? `/msp/clients/${encodeURIComponent(clientId)}` : null,
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.invoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        deps.stats.exceptionsCreated += 1;
      }
    }
  }
}
