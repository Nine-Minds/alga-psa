import { Knex } from 'knex';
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
}

interface ApplyCreditPayload {
  creditNoteInvoiceId: string;
  targetInvoiceId: string;
  amountCents: number;
  /** ISO currency of the target invoice; drives minor-unit scaling. Ops queued before this field existed are 2-digit (USD). */
  currencyCode?: string;
}

/** How long an apply_credit op may wait on missing mappings before we surface it. */
export const STALLED_APPLY_CREDIT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type NonCreditMemoSource = 'prepayment' | 'project_deposit';

/**
 * Credits backed by these positive invoices never produce a QBO CreditMemo.
 * Treating their invoice mapping as one would submit an invalid linked payment.
 */
async function resolveNonCreditMemoSource(
  deps: DrainDeps,
  creditNoteInvoiceId: string
): Promise<NonCreditMemoSource | null> {
  try {
    const sourceInvoice = await deps.knex('invoices')
      .where({ invoice_id: creditNoteInvoiceId, tenant: deps.tenantId })
      .select('invoice_type', 'is_prepayment')
      .first();
    if (sourceInvoice && (sourceInvoice.invoice_type === 'prepayment' || sourceInvoice.is_prepayment)) {
      return 'prepayment';
    }

    const projectDepositCredit = await deps.knex('transactions')
      .where({
        invoice_id: creditNoteInvoiceId,
        tenant: deps.tenantId,
        type: 'credit_issuance',
      })
      .whereRaw("metadata->>'project_billing_credit_kind' = ?", ['project_deposit'])
      .first('transaction_id');
    return projectDepositCredit ? 'project_deposit' : null;
  } catch {
    // Infra failure: treat as a normal credit-note source so the op stays pending rather
    // than terminally failing on a lookup error.
    return null;
  }
}

/**
 * Drain pending apply_credit ops.
 *
 * Each op links a QBO CreditMemo to a QBO Invoice via a zero-dollar Payment,
 * mirroring the Alga credit application in QBO so both systems agree on
 * outstanding balances.
 *
 * An op stays PENDING (without incrementing its attempt count) when either
 * the CreditMemo or the Invoice has not yet been exported to QBO — the op
 * will drain naturally on the next cycle after the export drains complete.
 */
export async function drainApplyCreditOps(deps: DrainDeps): Promise<void> {
  const queued = await deps.ops.listPending(deps.tenantId, deps.adapterType, {
    operation: 'apply_credit',
    targetRealm: deps.targetRealm
  });

  const pending = await omitRepresentedOperations(deps.knex, deps.tenantId, deps.ops,
    queued);

  if (pending.length === 0) {
    return;
  }

  // ── Capability gate ──────────────────────────────────────────────────────
  if (!adapterSupportsOutbound(deps.adapter, deps.adapterType, 'credit')) {
    await failUnsupportedOperations(deps, pending, {
      entityType: 'credit_allocation',
      operationLabel: 'credit application',
      providerLabel: deps.adapterType === 'xero' ? 'Xero' : deps.adapterType
    });
    return;
  }

  const providerOps: AccountingProviderOperations | null = deps.adapter?.providerOperations
    ? await deps.adapter.providerOperations(deps.tenantId, deps.targetRealm)
    : null;
  const providerLabel = deps.adapterType === 'xero' ? 'Xero' : 'QuickBooks';

  if (!providerOps && deps.adapterType !== 'quickbooks_online') {
    await failUnsupportedOperations(deps, pending, {
      entityType: 'credit_allocation',
      operationLabel: 'credit application',
      providerLabel
    });
    return;
  }

  let qboClient: QboClientService | null = null;
  if (!providerOps) {
    try {
      qboClient = await QboClientService.create(deps.tenantId, deps.targetRealm);
    } catch (error) {
      // Auth / setup error — leave all ops pending; the export drain will have
      // already surfaced a connection exception.
      logger.warn('[creditApplicationApplier] Cannot create QBO client; leaving apply_credit ops pending', {
        tenantId: deps.tenantId,
        targetRealm: deps.targetRealm,
        error: error instanceof Error ? error.message : error
      });
      return;
    }
  }

  for (const op of pending) {
    const payload = op.payload as unknown as ApplyCreditPayload | null;
    if (!payload?.creditNoteInvoiceId || !payload?.targetInvoiceId) {
      // Malformed op — skip to avoid blocking the drain.
      logger.warn('[creditApplicationApplier] apply_credit op missing payload fields', {
        opId: op.op_id,
        tenantId: deps.tenantId
      });
      await deps.ops.markFailed(deps.tenantId, op.op_id, 'Missing payload fields (creditNoteInvoiceId or targetInvoiceId)');
      deps.stats.opsFailed += 1;
      continue;
    }

    // ── Idempotency: skip if a credit_application mapping already exists ──
    const existingApplicationMapping = await deps.ledger.findByAlgaId(
      'credit_application',
      op.alga_entity_id,
      deps.targetRealm
    );
    if (existingApplicationMapping) {
      logger.debug('[creditApplicationApplier] Credit application already mapped; marking done', {
        opId: op.op_id,
        allocationId: op.alga_entity_id
      });
      await deps.ops.markDone(deps.tenantId, op.op_id);
      deps.stats.opsProcessed += 1;
      continue;
    }

    const nonCreditMemoSource = await resolveNonCreditMemoSource(
      deps,
      payload.creditNoteInvoiceId
    );
    if (nonCreditMemoSource) {
      const isProjectDeposit = nonCreditMemoSource === 'project_deposit';
      const message = isProjectDeposit
        ? `Credit drawn from a project deposit cannot sync as a ${providerLabel} credit note because its source document exports as a positive invoice.`
        : `Credit drawn from a prepayment cannot sync because prepayment invoices are not exported to ${providerLabel}.`;
      const result = await deps.exceptions.createOrUpdate({
        type: 'accounting_sync_export_error',
        entityType: 'credit_allocation',
        entityId: op.alga_entity_id,
        title: isProjectDeposit
          ? `Project deposit credit applied to a synced invoice — ${providerLabel} not updated`
          : `Prepayment credit applied to a synced invoice — ${providerLabel} not updated`,
        context: {
          adapter_type: deps.adapterType,
          provider_label: providerLabel,
          organisation_name: deps.organisationName ?? null,
          direction: 'outbound',
          occurred_at: new Date().toISOString(),
          summary_code: isProjectDeposit
            ? 'project_deposit_credit_not_syncable'
            : 'prepayment_credit_not_syncable',
          what_happened: message,
          impact: `The credit application was not pushed to ${providerLabel}.`,
          next_step: `Settle the invoice inside ${providerLabel} (apply the customer's credit or record the payment there) so both systems agree, then resolve this task.`,
          reason: isProjectDeposit
            ? 'project_deposit_credit_not_syncable'
            : 'prepayment_credit_not_syncable',
          alga_entity_id: op.alga_entity_id,
          alga_credit_note_invoice_id: payload.creditNoteInvoiceId,
          alga_target_invoice_id: payload.targetInvoiceId,
          alga_invoice_id: payload.targetInvoiceId,
          amount_cents: payload.amountCents,
          currency_code: payload.currencyCode ?? null,
          requested_amount_cents: payload.amountCents,
          message,
          details:
            `${message} Settle the invoice inside ${providerLabel} (apply the customer's credit or record the ` +
            'payment there) so both systems agree, then resolve this exception.',
          realm: deps.targetRealm,
          record_links: {
            invoice_href: `/msp/invoices/${encodeURIComponent(payload.targetInvoiceId)}`,
            settings_href: buildAccountingSettingsHref(deps.adapterType),
          }
        }
      });
      if (result.created) {
        deps.stats.exceptionsCreated += 1;
      }
      await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;
      continue;
    }

    // ── Resolve both QBO entity IDs ────────────────────────────────────
    // Exact tenant + provider + type + realm match; a mapping in another
    // company or a tombstone never satisfies these lookups.
    const creditMemoMapping = await deps.ledger.findByAlgaId('invoice', payload.creditNoteInvoiceId, deps.targetRealm);
    const invoiceMapping = await deps.ledger.findByAlgaId('invoice', payload.targetInvoiceId, deps.targetRealm);

    if (!creditMemoMapping || !invoiceMapping) {
      const blockedCredit = creditMemoMapping
        ? null
        : await deps.ledger.findNonConsumable('invoice', payload.creditNoteInvoiceId, deps.targetRealm);
      const blockedInvoice = invoiceMapping
        ? null
        : await deps.ledger.findNonConsumable('invoice', payload.targetInvoiceId, deps.targetRealm);

      if (blockedCredit || blockedInvoice) {
        const blockedName = blockedCredit ? 'credit note' : 'invoice';
        const reason = (blockedCredit ?? blockedInvoice)!.deleted_at
          ? `was unlinked from ${providerLabel}`
          : `maps to a different ${providerLabel} company`;
        const message = `Cannot apply credit: the ${blockedName} ${reason}. Relink it to this company first.`;
        logger.warn('[creditApplicationApplier] Credit application blocked by non-consumable mapping', {
          opId: op.op_id,
          allocationId: op.alga_entity_id,
          blockedCredit: Boolean(blockedCredit),
          blockedInvoice: Boolean(blockedInvoice)
        });
        await deps.ops.markFailed(deps.tenantId, op.op_id, message);
        deps.stats.opsFailed += 1;
        await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'credit_allocation',
          entityId: op.alga_entity_id,
          title: 'Credit application blocked — document mapping is unlinked or points at another company',
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'credit_application_mapping_non_consumable',
            what_happened: message,
            impact: `No ${providerLabel} document was touched.`,
            next_step: `Relink the document in Accounting settings, then retry the credit application.`,
            reason: 'credit_application_mapping_non_consumable',
            alga_entity_id: op.alga_entity_id,
            alga_credit_note_invoice_id: payload.creditNoteInvoiceId,
            alga_target_invoice_id: payload.targetInvoiceId,
            alga_invoice_id: payload.targetInvoiceId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? null,
            requested_amount_cents: payload.amountCents,
            message,
            details:
              `${message} No ${providerLabel} document was touched. Relink the document in the accounting ` +
              'mapping screen, then retry the credit application.',
            realm: deps.targetRealm,
            record_links: {
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.targetInvoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        deps.stats.exceptionsCreated += 1;
        continue;
      }

      // Otherwise an export simply hasn't drained yet — leave pending without
      // burning attempts. But waiting is only healthy for so long: past the
      // stall window, surface an exception instead of hiding behind the
      // pending-ops counter (it auto-resolves when the application lands).
      const ageMs = Date.now() - Date.parse(String(op.created_at));
      if (Number.isFinite(ageMs) && ageMs > STALLED_APPLY_CREDIT_AGE_MS) {
        const result = await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'credit_allocation',
          entityId: op.alga_entity_id,
          title: 'Credit application has been waiting on an invoice export for over a week',
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: String(op.created_at ?? new Date().toISOString()),
            summary_code: 'apply_credit_stalled',
            what_happened: `This credit application is waiting for a document that has not exported to ${providerLabel}.`,
            impact: `The credit remains unapplied in ${providerLabel} until both the credit note and target invoice are mapped.`,
            next_step: `Check why the credit note or target invoice has not synced to ${providerLabel} (export exceptions, go-live cutoff, or automatic sync toggle). The application pushes automatically once both documents are mapped.`,
            reason: 'apply_credit_stalled',
            alga_entity_id: op.alga_entity_id,
            alga_credit_note_invoice_id: payload.creditNoteInvoiceId,
            alga_target_invoice_id: payload.targetInvoiceId,
            alga_invoice_id: payload.targetInvoiceId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? null,
            has_credit_memo_mapping: Boolean(creditMemoMapping),
            has_invoice_mapping: Boolean(invoiceMapping),
            op_created_at: op.created_at,
            details:
              `This credit application is waiting for a document that has not exported to ${providerLabel}. ` +
              'Check why the credit note or target invoice has not synced (export exceptions, go-live cutoff, ' +
              'auto-sync toggle); the application pushes automatically once both documents are mapped.',
            realm: deps.targetRealm,
            record_links: {
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.targetInvoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        if (result.created) {
          deps.stats.exceptionsCreated += 1;
        }
      }

      logger.debug('[creditApplicationApplier] Mappings not yet available; leaving apply_credit op pending', {
        opId: op.op_id,
        hasCreditMemoMapping: Boolean(creditMemoMapping),
        hasInvoiceMapping: Boolean(invoiceMapping)
      });
      // Do NOT call markFailed — just leave pending so attempt count stays stable.
      continue;
    }

    const qboCreditMemoId = creditMemoMapping.external_entity_id;
    const qboInvoiceId = invoiceMapping.external_entity_id;

    // ── Defensive: confirm the CreditMemo still carries this credit ────
    // QBO's company setting 'Automatically apply credits' (ON by default)
    // may have already applied the exported CreditMemo to the customer's
    // oldest open invoice — possibly a different one than Alga chose. A
    // bookkeeper applying it by hand has the same effect. Pushing the
    // linking Payment blindly would double-apply the credit, so check the
    // CM's remaining balance first and surface a conflict instead.
    try {
      let remainingCents: number | null;
      let creditMemoMissing: boolean;
      if (providerOps) {
        remainingCents = await providerOps.getCreditRemainingCents(qboCreditMemoId);
        creditMemoMissing = remainingCents === null;
      } else {
        const qboCreditMemo = await qboClient!.read<any>('CreditMemo', qboCreditMemoId);
        creditMemoMissing = !qboCreditMemo;
        const remainingDollars = Number(qboCreditMemo?.Balance);
        remainingCents = Number.isFinite(remainingDollars)
          ? toMinorUnits(remainingDollars, 'en-US', qboCreditMemo?.CurrencyRef?.value ?? payload.currencyCode ?? 'USD')
          : null;
      }

      if (creditMemoMissing || (remainingCents !== null && remainingCents < payload.amountCents)) {
        const message = creditMemoMissing
          ? `${providerLabel} CreditMemo ${qboCreditMemoId} no longer exists`
          : `${providerLabel} CreditMemo ${qboCreditMemoId} has only ${remainingCents} cents of credit remaining; ` +
            `Alga applied ${payload.amountCents} cents — the provider likely auto-applied the credit to another invoice`;

        logger.warn('[creditApplicationApplier] Credit memo conflict; not pushing application', {
          opId: op.op_id,
          qboCreditMemoId,
          remainingCents,
          requestedCents: payload.amountCents
        });

        const result = await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'credit_allocation',
          entityId: op.alga_entity_id,
          title: `Credit was already applied in ${providerLabel} — Alga application not synced`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'qbo_credit_already_consumed',
            what_happened: message,
            impact: `Alga did not push the credit application to avoid double-applying the credit in ${providerLabel}.`,
            next_step:
              deps.adapterType === 'quickbooks_online'
                ? `Check QuickBooks Account and Settings → Advanced → Automation → 'Automatically apply credits' and reconcile which invoice should carry the credit. Once freed in QuickBooks, the application retries automatically.`
                : `Reconcile which invoice carries the credit in ${providerLabel}. Once freed, the application retries automatically.`,
            reason: 'qbo_credit_already_consumed',
            alga_entity_id: op.alga_entity_id,
            alga_credit_note_invoice_id: payload.creditNoteInvoiceId,
            alga_target_invoice_id: payload.targetInvoiceId,
            alga_invoice_id: payload.targetInvoiceId,
            external_invoice_id: qboInvoiceId,
            qbo_credit_memo_id: qboCreditMemoId,
            qbo_invoice_id: qboInvoiceId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? null,
            requested_amount_cents: payload.amountCents,
            remaining_credit_cents: remainingCents,
            message,
            details:
              `${message}. Reconcile which invoice should carry the credit in ${providerLabel}. ` +
              `Once the credit is freed in ${providerLabel}, the application retries automatically.`,
            realm: deps.targetRealm,
            record_links: {
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.targetInvoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        if (result.created) {
          deps.stats.exceptionsCreated += 1;
        }

        await deps.ops.markFailed(deps.tenantId, op.op_id, message);
        deps.stats.opsFailed += 1;
        continue;
      }
    } catch (error) {
      // Read failure is transient — retry next cycle rather than push blind.
      const message = error instanceof Error ? error.message : 'Failed to read QBO credit memo';
      logger.warn('[creditApplicationApplier] Could not verify credit memo balance; retrying later', {
        opId: op.op_id,
        qboCreditMemoId,
        error: message
      });
      await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;
      continue;
    }

    // ── Revalidate the target invoice exists before creating the link ────
    // The credit memo balance is verified above; the target invoice must also
    // still exist in this company, or the linking payment would be written
    // against a ghost document. Read it once and reuse the result for the
    // customer ref when the mapping metadata lacks one.
    let qboInvoiceForRevalidation: any = null;
    try {
      qboInvoiceForRevalidation = providerOps
        ? await providerOps.readDocument('Invoice', qboInvoiceId)
        : await qboClient!.read<any>('Invoice', qboInvoiceId);
    } catch (error) {
      const message = error instanceof Error ? error.message : `Failed to read ${providerLabel} invoice`;
      logger.warn('[creditApplicationApplier] Could not revalidate target invoice; retrying later', {
        opId: op.op_id,
        qboInvoiceId,
        error: message
      });
      await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;
      continue;
    }

    if (!qboInvoiceForRevalidation) {
      const message = `${providerLabel} Invoice ${qboInvoiceId} no longer exists in this company — credit application not pushed`;
      logger.warn('[creditApplicationApplier] Target invoice missing at push time; marking failed', {
        opId: op.op_id,
        qboInvoiceId
      });
      await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      await deps.exceptions.createOrUpdate({
        type: 'accounting_sync_export_error',
        entityType: 'credit_allocation',
        entityId: op.alga_entity_id,
        title: `Credit application blocked — ${providerLabel} invoice is missing`,
        context: {
          adapter_type: deps.adapterType,
          provider_label: providerLabel,
          organisation_name: deps.organisationName ?? null,
          direction: 'outbound',
          occurred_at: new Date().toISOString(),
          summary_code: 'credit_application_invoice_missing',
          what_happened: message,
          impact: `No credit application was created in ${providerLabel}.`,
          next_step: `Re-link the invoice in Accounting settings, then retry the credit application.`,
          reason: 'credit_application_invoice_missing',
          alga_entity_id: op.alga_entity_id,
          alga_credit_note_invoice_id: payload.creditNoteInvoiceId,
          alga_target_invoice_id: payload.targetInvoiceId,
          alga_invoice_id: payload.targetInvoiceId,
          external_invoice_id: qboInvoiceId,
          qbo_credit_memo_id: qboCreditMemoId,
          qbo_invoice_id: qboInvoiceId,
          amount_cents: payload.amountCents,
          currency_code: payload.currencyCode ?? null,
          requested_amount_cents: payload.amountCents,
          message,
          details:
            `${message}. Re-link the invoice in the accounting mapping screen, then retry the credit application.`,
          realm: deps.targetRealm,
          record_links: {
            invoice_href: `/msp/invoices/${encodeURIComponent(payload.targetInvoiceId)}`,
            settings_href: buildAccountingSettingsHref(deps.adapterType),
          }
        }
      });
      deps.stats.exceptionsCreated += 1;
      continue;
    }

    // ── Resolve the QBO customer ID from the target invoice mapping ────
    // The customer ref is stored in the invoice's QBO entity. We look it
    // up from the metadata; if unavailable we fetch from QBO directly.
    let qboCustomerId: string | null =
      (invoiceMapping.metadata as any)?.customer_ref ??
      (invoiceMapping.metadata as any)?.customerId ??
      null;

    if (!qboCustomerId) {
      // The revalidation read above already has the customer ref — use it
      // instead of a second remote read.
      qboCustomerId = providerOps
        ? (qboInvoiceForRevalidation?.customerExternalId ?? null)
        : (qboInvoiceForRevalidation?.CustomerRef?.value ?? null);
    }

    if (!qboCustomerId) {
      const message = `Could not resolve ${providerLabel} customer ID for credit application`;
      const nextStatus = await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;
      if (nextStatus === 'skipped') {
        await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'credit_allocation',
          entityId: op.alga_entity_id,
          title: `Credit application keeps failing in ${providerLabel}`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'credit_application_customer_missing',
            what_happened: message,
            impact: `The credit application could not be pushed to ${providerLabel}.`,
            next_step: `Check the customer and invoice mappings in Accounting settings, then retry sync.`,
            alga_entity_id: op.alga_entity_id,
            alga_invoice_id: payload.targetInvoiceId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? null,
            attempts: op.attempts + 1,
            message,
            details: message,
            realm: deps.targetRealm,
            record_links: {
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.targetInvoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        deps.stats.exceptionsCreated += 1;
      }
      continue;
    }

    // ── Create the zero-dollar link between CreditMemo → Invoice ─────────
    const amountDollars = fromMinorUnits(Math.round(payload.amountCents), 'en-US', payload.currencyCode ?? 'USD');
    const paymentPayload = {
      CustomerRef: { value: qboCustomerId },
      ...(payload.currencyCode ? { CurrencyRef: { value: payload.currencyCode } } : {}),
      TotalAmt: 0,
      Line: [
        {
          Amount: amountDollars,
          LinkedTxn: [{ TxnId: qboInvoiceId, TxnType: 'Invoice' }]
        },
        {
          Amount: amountDollars,
          LinkedTxn: [{ TxnId: qboCreditMemoId, TxnType: 'CreditMemo' }]
        }
      ],
      PrivateNote: 'Credit application from Alga'
    };

    try {
      if (await deps.ops.markInProgress(deps.tenantId, op.op_id) === false) continue;
      let externalPaymentId: string;
      if (providerOps) {
        const created = await providerOps.applyCredit({
          externalCreditNoteId: qboCreditMemoId,
          externalInvoiceId: qboInvoiceId,
          externalCustomerId: qboCustomerId,
          amountCents: payload.amountCents,
          currency: payload.currencyCode
        });
        externalPaymentId = created.externalPaymentId;
      } else {
        const createdPayment = await qboClient!.create<any>('Payment', paymentPayload);
        externalPaymentId = createdPayment?.Id ?? createdPayment?.payment?.Id;
        if (!externalPaymentId) {
          throw new Error('QBO Payment response missing Id');
        }
      }

      // Store mapping for idempotency and echo suppression.
      await deps.ledger.insert({
        algaEntityType: 'credit_application',
        algaEntityId: op.alga_entity_id,
        externalEntityId: externalPaymentId,
        targetRealm: deps.targetRealm,
        syncStatus: 'synced',
        metadata: {
          credit_note_invoice_id: payload.creditNoteInvoiceId,
          target_invoice_id: payload.targetInvoiceId,
          amount_cents: payload.amountCents,
          qbo_credit_memo_id: qboCreditMemoId,
          qbo_invoice_id: qboInvoiceId
        }
      });

      await deps.ops.markDone(deps.tenantId, op.op_id);
      deps.stats.opsProcessed += 1;

      // The application landed, so any earlier conflict exception is moot.
      await deps.exceptions.resolve('accounting_sync_export_error', 'credit_allocation', op.alga_entity_id, {
        adapterType: deps.adapterType,
        targetRealm: deps.targetRealm,
      });

      logger.info('[creditApplicationApplier] Credit application synced to accounting provider', {
        tenantId: deps.tenantId,
        allocationId: op.alga_entity_id,
        externalPaymentId,
        qboCreditMemoId,
        qboInvoiceId
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : `${providerLabel} payment creation failed`;
      logger.warn('[creditApplicationApplier] Failed to create credit-application link in accounting provider', {
        opId: op.op_id,
        tenantId: deps.tenantId,
        error: message
      });
      const nextStatus = await deps.ops.markFailed(deps.tenantId, op.op_id, message);
      deps.stats.opsFailed += 1;

      if (nextStatus === 'skipped') {
        await deps.exceptions.createOrUpdate({
          type: 'accounting_sync_export_error',
          entityType: 'credit_allocation',
          entityId: op.alga_entity_id,
          title: `Credit application keeps failing in ${providerLabel}`,
          context: {
            adapter_type: deps.adapterType,
            provider_label: providerLabel,
            organisation_name: deps.organisationName ?? null,
            direction: 'outbound',
            occurred_at: new Date().toISOString(),
            summary_code: 'credit_application_failed',
            what_happened: message,
            impact: `The credit application could not be pushed to ${providerLabel}.`,
            next_step: `Review the error details and ${providerLabel} settings, then retry sync.`,
            alga_entity_id: op.alga_entity_id,
            alga_invoice_id: payload.targetInvoiceId,
            external_invoice_id: qboInvoiceId,
            amount_cents: payload.amountCents,
            currency_code: payload.currencyCode ?? null,
            attempts: op.attempts + 1,
            message,
            details: message,
            realm: deps.targetRealm,
            record_links: {
              invoice_href: `/msp/invoices/${encodeURIComponent(payload.targetInvoiceId)}`,
              settings_href: buildAccountingSettingsHref(deps.adapterType),
            }
          }
        });
        deps.stats.exceptionsCreated += 1;
      }
    }
  }
}
