'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { ExternalLink, CheckCircle2, Hand, UserMinus, XCircle } from 'lucide-react';
import { fromMinorUnits } from '@alga-psa/core';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { DrawerHeader } from '@alga-psa/ui/components/Drawer';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { handleError } from '@alga-psa/ui/lib/errorHandling';
import {
  ACCOUNTING_EXCEPTIONS_CHANGED_EVENT,
  accountingProviderLabel,
  isAccountingExceptionTaskType,
} from '@alga-psa/shared/workflow/persistence/accountingExceptionLinks';
import { toast } from 'react-hot-toast';

export interface WorkflowTaskDrawerDetails {
  taskId: string;
  executionId: string;
  title: string;
  description?: string;
  status: string;
  priority: string;
  dueDate?: string;
  assignedRoles?: string[];
  assignedUsers?: string[];
  contextData?: Record<string, unknown>;
  formId?: string;
  formSchema?: {
    jsonSchema: Record<string, unknown>;
    uiSchema?: Record<string, unknown>;
    defaultValues?: Record<string, unknown>;
  };
  createdAt: string;
  claimedAt?: string;
  claimedBy?: string;
  claimedByName?: string;
  completedAt?: string;
  completedBy?: string;
  systemTaskType?: string;
  responseData?: Record<string, unknown>;
}

interface WorkflowTaskDetailPanelProps {
  taskDetails: WorkflowTaskDrawerDetails;
  currentUserId: string;
  onClaim?: () => Promise<void>;
  onUnclaim?: () => Promise<void>;
  onComplete?: (formData: Record<string, unknown>) => Promise<void>;
  onDismiss?: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onCloseAndRefresh: () => void;
  renderForm?: () => React.ReactNode;
}

function safeRelativeHref(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('/msp/') || trimmed.startsWith('//')) return null;
  return trimmed;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function statusBadgeVariant(status: string): 'default' | 'secondary' | 'success' | 'warning' | 'error' {
  switch (status) {
    case 'completed':
      return 'success';
    case 'claimed':
    case 'in_progress':
      return 'warning';
    case 'cancelled':
    case 'canceled':
    case 'expired':
      return 'error';
    default:
      return 'secondary';
  }
}

export function isAccountingExceptionTaskDetails(taskDetails: WorkflowTaskDrawerDetails): boolean {
  return (
    taskDetails.formId === 'accounting-sync-exception-form' ||
    isAccountingExceptionTaskType(taskDetails.systemTaskType)
  );
}

export function dispatchAccountingExceptionsChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(ACCOUNTING_EXCEPTIONS_CHANGED_EVENT));
  }
}

export function WorkflowTaskDetailPanel({
  taskDetails,
  currentUserId,
  onClaim,
  onUnclaim,
  onComplete,
  onDismiss,
  onRefresh,
  onCloseAndRefresh,
  renderForm,
}: WorkflowTaskDetailPanelProps) {
  const { t } = useTranslation('msp/user-activities');
  const { formatDate, formatCurrency, formatNumber } = useFormatters();
  const [busyAction, setBusyAction] = useState<'claim' | 'unclaim' | 'complete' | 'dismiss' | null>(null);

  const isAccounting = isAccountingExceptionTaskDetails(taskDetails);
  const ctx: Record<string, unknown> =
    taskDetails.contextData && typeof taskDetails.contextData === 'object'
      ? taskDetails.contextData
      : {};

  const status = String(taskDetails.status || 'pending');
  const isOpen = status === 'pending' || status === 'claimed' || status === 'in_progress';
  const canClaim = status === 'pending' && Boolean(onClaim);
  const canUnclaim = status === 'claimed' && taskDetails.claimedBy === currentUserId && Boolean(onUnclaim);
  const canDismiss = isOpen && Boolean(onDismiss);
  const canComplete = isAccounting && isOpen && Boolean(onComplete);

  const adapterType = nonEmptyString(ctx.adapter_type);
  const providerLabel = nonEmptyString(ctx.provider_label) ?? accountingProviderLabel(adapterType);
  const organisationName = nonEmptyString(ctx.organisation_name) ?? nonEmptyString(ctx.realm);
  const direction = ctx.direction === 'outbound' ? 'outbound' : ctx.direction === 'inbound' ? 'inbound' : null;
  const occurredAt = nonEmptyString(ctx.occurred_at);
  const lastSeenAt = nonEmptyString(ctx.last_seen_at);
  const whatHappened = nonEmptyString(ctx.what_happened) ?? nonEmptyString(ctx.message) ?? taskDetails.title;
  const impact = nonEmptyString(ctx.impact);
  const nextStep = nonEmptyString(ctx.next_step);
  const externalPaymentId = nonEmptyString(ctx.external_payment_id);
  const paymentReference = nonEmptyString(ctx.payment_reference);
  const externalInvoiceId = nonEmptyString(ctx.external_invoice_id);
  const externalInvoiceNumber = nonEmptyString(ctx.external_invoice_number);
  const algaInvoiceNumber = nonEmptyString(ctx.alga_invoice_number);
  const clientName = nonEmptyString(ctx.client_name);
  const providerCustomerName = nonEmptyString(ctx.provider_customer_name);

  const unmappedInvoices: Array<{ external_invoice_id: string; external_invoice_number?: string | null }> =
    Array.isArray(ctx.unmapped_external_invoices)
      ? ctx.unmapped_external_invoices
          .filter(
            (item: unknown): item is Record<string, unknown> =>
              typeof item === 'object' && item !== null && Boolean(nonEmptyString((item as Record<string, unknown>).external_invoice_id)),
          )
          .map((item) => ({
            external_invoice_id: String(item.external_invoice_id).trim(),
            external_invoice_number: nonEmptyString(item.external_invoice_number),
          }))
      : Array.isArray(ctx.unmapped_external_invoice_ids)
        ? ctx.unmapped_external_invoice_ids
            .filter((id: unknown) => nonEmptyString(id))
            .map((id: unknown) => ({ external_invoice_id: String(id).trim(), external_invoice_number: null }))
        : [];

  const amountCents = typeof ctx.amount_cents === 'number' && Number.isFinite(ctx.amount_cents) ? ctx.amount_cents : null;
  const currencyCode = nonEmptyString(ctx.currency_code);
  const formattedAmount =
    amountCents !== null
      ? currencyCode
        ? formatCurrency(fromMinorUnits(amountCents, 'en-US', currencyCode), currencyCode)
        : formatNumber(fromMinorUnits(amountCents, 'en-US', 'USD'), {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })
      : null;

  const rawLinks = (ctx.record_links && typeof ctx.record_links === 'object' ? ctx.record_links : {}) as Record<string, unknown>;
  const clientHref = safeRelativeHref(rawLinks.client_href);
  const invoiceHref = safeRelativeHref(rawLinks.invoice_href);
  const batchHref = safeRelativeHref(rawLinks.batch_href);
  const settingsHref =
    safeRelativeHref(rawLinks.settings_href) ??
    (adapterType === 'xero'
      ? '/msp/settings?tab=integrations&category=accounting&accounting_integration=xero'
      : adapterType === 'quickbooks_online'
        ? '/msp/settings?tab=integrations&category=accounting&accounting_integration=qbo'
        : '/msp/settings?tab=integrations&category=accounting');

  const formatTimestamp = (iso: string | null | undefined) => {
    if (!iso) return null;
    try {
      return formatDate(iso, { dateStyle: 'medium', timeStyle: 'short' });
    } catch {
      return iso;
    }
  };

  const runAction = async (
    kind: 'claim' | 'unclaim' | 'complete' | 'dismiss',
    fn: () => Promise<void>,
    closeAfter: boolean,
    successText: string,
    errorText: string,
  ) => {
    try {
      setBusyAction(kind);
      await fn();
      dispatchAccountingExceptionsChanged();
      toast.success(successText);
      if (closeAfter) {
        onCloseAndRefresh();
      } else {
        await onRefresh();
      }
    } catch (err) {
      handleError(err, errorText);
    } finally {
      setBusyAction(null);
    }
  };

  const statusLabel = t(`accountingExceptions.status.${status}`, {
    defaultValue: status.replace(/_/g, ' '),
  });

  const directionLabel =
    direction === 'inbound'
      ? t('accountingExceptions.direction.inbound', {
          provider: providerLabel,
          defaultValue: 'Inbound ({{provider}} → Alga)',
        })
      : direction === 'outbound'
        ? t('accountingExceptions.direction.outbound', {
            provider: providerLabel,
            defaultValue: 'Outbound (Alga → {{provider}})',
          })
        : null;

  return (
    <div className="h-full space-y-block">
      <DrawerHeader
        title={
          isAccounting
            ? t('accountingExceptions.drawerTitle', { defaultValue: 'Accounting sync exception' })
            : t('drawer.workflowTaskTitle', { defaultValue: 'Workflow task' })
        }
      />

      {/* Lifecycle status & ownership bar */}
      <div
        id="workflow-task-lifecycle-bar"
        className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile space-y-block"
      >
        <div className="flex flex-wrap items-center justify-between gap-toolbar">
          <div className="flex flex-wrap items-center gap-toolbar">
            <Badge variant={statusBadgeVariant(status)}>{statusLabel}</Badge>
            {isAccounting && (
              <Badge variant="outline">
                {organisationName ? `${providerLabel} · ${organisationName}` : providerLabel}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-toolbar">
            {canClaim && onClaim && (
              <Button
                id="workflow-task-claim-button"
                type="button"
                size="sm"
                variant="outline"
                className="gap-toolbar"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction(
                    'claim',
                    () => onClaim(),
                    false,
                    t('accountingExceptions.toast.claimed', { defaultValue: 'Task claimed' }),
                    t('accountingExceptions.toast.claimFailed', { defaultValue: 'Failed to claim task' }),
                  )
                }
              >
                <Hand className="h-3.5 w-3.5" />
                {t('accountingExceptions.actions.claim', { defaultValue: 'Claim task' })}
              </Button>
            )}
            {canUnclaim && onUnclaim && (
              <Button
                id="workflow-task-unclaim-button"
                type="button"
                size="sm"
                variant="outline"
                className="gap-toolbar"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction(
                    'unclaim',
                    () => onUnclaim(),
                    false,
                    t('accountingExceptions.toast.unclaimed', { defaultValue: 'Task unclaimed' }),
                    t('accountingExceptions.toast.unclaimFailed', { defaultValue: 'Failed to unclaim task' }),
                  )
                }
              >
                <UserMinus className="h-3.5 w-3.5" />
                {t('accountingExceptions.actions.unclaim', { defaultValue: 'Unclaim task' })}
              </Button>
            )}
            {canDismiss && onDismiss && (
              <Button
                id="workflow-task-dismiss-button"
                type="button"
                size="sm"
                variant="outline"
                className="gap-toolbar"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction(
                    'dismiss',
                    () => onDismiss(),
                    true,
                    t('accountingExceptions.toast.dismissed', { defaultValue: 'Exception dismissed' }),
                    t('accountingExceptions.toast.dismissFailed', { defaultValue: 'Failed to dismiss task' }),
                  )
                }
              >
                <XCircle className="h-3.5 w-3.5" />
                {t('accountingExceptions.actions.dismiss', { defaultValue: 'Dismiss' })}
              </Button>
            )}
            {canComplete && onComplete && (
              <Button
                id="workflow-task-complete-button"
                type="button"
                size="sm"
                variant="default"
                className="gap-toolbar"
                disabled={busyAction !== null}
                onClick={() =>
                  void runAction(
                    'complete',
                    () =>
                      onComplete({
                        message: whatHappened,
                        details: nonEmptyString(ctx.details) ?? whatHappened,
                        settingsLink: settingsHref,
                      }),
                    true,
                    t('accountingExceptions.toast.completed', { defaultValue: 'Exception marked complete' }),
                    t('accountingExceptions.toast.completeFailed', { defaultValue: 'Failed to complete task' }),
                  )
                }
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                {t('accountingExceptions.actions.complete', { defaultValue: 'Complete task' })}
              </Button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap gap-x-tile-x gap-y-fact text-xs text-muted-foreground">
          {taskDetails.claimedByName && (
            <span>
              {t('accountingExceptions.fields.claimedBy', {
                name: taskDetails.claimedByName,
                defaultValue: 'Claimed by {{name}}',
              })}
              {taskDetails.claimedAt ? ` (${formatTimestamp(taskDetails.claimedAt)})` : ''}
            </span>
          )}
          {taskDetails.createdAt && (
            <span>
              {t('accountingExceptions.fields.createdAt', {
                date: formatTimestamp(taskDetails.createdAt) ?? '',
                defaultValue: 'Created {{date}}',
              })}
            </span>
          )}
          {lastSeenAt && (
            <span>
              {t('accountingExceptions.fields.lastSeenAt', {
                date: formatTimestamp(lastSeenAt) ?? '',
                defaultValue: 'Last seen {{date}}',
              })}
            </span>
          )}
        </div>
      </div>

      {isAccounting ? (
        <div id="accounting-exception-details" className="space-y-block">
          <Alert variant="warning" id="accounting-exception-what-happened">
            <AlertDescription className="space-y-fact">
              <p className="font-medium text-[rgb(var(--color-text-900))]">{taskDetails.title}</p>
              {whatHappened && whatHappened !== taskDetails.title && (
                <p className="text-sm text-[rgb(var(--color-text-700))]">{whatHappened}</p>
              )}
            </AlertDescription>
          </Alert>

          {/* Key facts grid */}
          <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile space-y-block">
            <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
              {t('accountingExceptions.sections.affectedRecords', { defaultValue: 'Affected records' })}
            </h3>
            <dl className="grid grid-cols-1 gap-x-tile-x gap-y-field sm:grid-cols-2 text-sm">
              {directionLabel && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.direction', { defaultValue: 'Direction' })}
                  </dt>
                  <dd className="font-medium text-[rgb(var(--color-text-900))]">{directionLabel}</dd>
                </div>
              )}

              {occurredAt && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.occurredAt', { defaultValue: 'Occurred' })}
                  </dt>
                  <dd className="font-medium text-[rgb(var(--color-text-900))]">{formatTimestamp(occurredAt)}</dd>
                </div>
              )}

              {formattedAmount && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.amount', { defaultValue: 'Amount' })}
                  </dt>
                  <dd className="font-medium tabular-nums text-[rgb(var(--color-text-900))]">
                    {currencyCode ? `${formattedAmount} ${currencyCode}` : formattedAmount}
                  </dd>
                </div>
              )}

              {clientName ? (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.client', { defaultValue: 'Client' })}
                  </dt>
                  <dd className="font-medium text-[rgb(var(--color-text-900))]">
                    {clientHref ? (
                      <Link href={clientHref} className="underline text-primary hover:opacity-80">
                        {clientName}
                      </Link>
                    ) : (
                      clientName
                    )}
                  </dd>
                </div>
              ) : providerCustomerName ? (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.providerCustomer', {
                      provider: providerLabel,
                      defaultValue: '{{provider}} customer (unlinked)',
                    })}
                  </dt>
                  <dd className="font-medium text-[rgb(var(--color-text-900))]">{providerCustomerName}</dd>
                </div>
              ) : null}

              {externalPaymentId && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.providerPaymentId', {
                      provider: providerLabel,
                      defaultValue: '{{provider}} payment ID',
                    })}
                  </dt>
                  <dd className="font-identifier text-xs text-[rgb(var(--color-text-900))] break-all">
                    {externalPaymentId}
                  </dd>
                </div>
              )}

              {paymentReference && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.paymentReference', { defaultValue: 'Payment reference' })}
                  </dt>
                  <dd className="font-medium text-[rgb(var(--color-text-900))] break-all">{paymentReference}</dd>
                </div>
              )}

              {algaInvoiceNumber && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.algaInvoiceNumber', { defaultValue: 'Alga invoice number' })}
                  </dt>
                  <dd className="font-medium text-[rgb(var(--color-text-900))]">
                    {invoiceHref ? (
                      <Link href={invoiceHref} className="underline text-primary hover:opacity-80">
                        {algaInvoiceNumber}
                      </Link>
                    ) : (
                      algaInvoiceNumber
                    )}
                  </dd>
                </div>
              )}

              {unmappedInvoices.length === 0 && externalInvoiceId && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.providerInvoiceId', {
                      provider: providerLabel,
                      defaultValue: '{{provider}} invoice ID',
                    })}
                  </dt>
                  <dd className="font-identifier text-xs text-[rgb(var(--color-text-900))] break-all">
                    {externalInvoiceId}
                  </dd>
                </div>
              )}

              {unmappedInvoices.length === 0 && externalInvoiceNumber && (
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('accountingExceptions.fields.invoiceNumber', { defaultValue: 'Invoice number' })}
                  </dt>
                  <dd className="font-medium text-[rgb(var(--color-text-900))]">{externalInvoiceNumber}</dd>
                </div>
              )}
            </dl>

            {unmappedInvoices.length > 0 && (
              <div className="pt-line border-t border-[rgb(var(--color-border-200))] space-y-head">
                <p className="text-xs font-medium text-muted-foreground">
                  {t('accountingExceptions.fields.unmappedInvoices', {
                    provider: providerLabel,
                    defaultValue: 'Unmapped {{provider}} invoices referenced by this payment',
                  })}
                </p>
                <ul className="space-y-list-row text-sm">
                  {unmappedInvoices.map((inv) => (
                    <li
                      key={inv.external_invoice_id}
                      className="flex flex-wrap items-center gap-x-block gap-y-fact rounded bg-[rgb(var(--color-background))] px-control-x py-list-row border border-[rgb(var(--color-border-200))]"
                    >
                      <span className="text-xs text-muted-foreground">
                        {t('accountingExceptions.fields.providerInvoiceId', {
                          provider: providerLabel,
                          defaultValue: '{{provider}} invoice ID',
                        })}
                        :
                      </span>
                      <span className="font-identifier text-xs text-[rgb(var(--color-text-900))]">
                        {inv.external_invoice_id}
                      </span>
                      {inv.external_invoice_number && (
                        <>
                          <span className="text-xs text-muted-foreground">
                            {t('accountingExceptions.fields.invoiceNumber', { defaultValue: 'Invoice number' })}:
                          </span>
                          <span className="font-medium text-xs text-[rgb(var(--color-text-900))]">
                            {inv.external_invoice_number}
                          </span>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {impact && (
            <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile space-y-tile-head">
              <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('accountingExceptions.sections.impact', { defaultValue: 'Impact' })}
              </h3>
              <p className="text-sm text-[rgb(var(--color-text-700))]">{impact}</p>
            </div>
          )}

          {nextStep && (
            <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile space-y-tile-head">
              <h3 className="text-sm font-semibold text-[rgb(var(--color-text-900))]">
                {t('accountingExceptions.sections.nextStep', { defaultValue: 'What to do next' })}
              </h3>
              <p className="text-sm text-[rgb(var(--color-text-700))]">{nextStep}</p>
            </div>
          )}

          {/* Action links */}
          <div className="flex flex-wrap items-center gap-toolbar">
            {invoiceHref && (
              <Link
                id="accounting-exception-open-invoice-link"
                href={invoiceHref}
                className="inline-flex items-center gap-toolbar min-h-control-sm rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-control-x text-sm font-medium text-[rgb(var(--color-text-900))] hover:bg-[rgb(var(--color-background))]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t('accountingExceptions.links.openInvoice', { defaultValue: 'Open invoice' })}
              </Link>
            )}
            {clientHref && (
              <Link
                id="accounting-exception-open-client-link"
                href={clientHref}
                className="inline-flex items-center gap-toolbar min-h-control-sm rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-control-x text-sm font-medium text-[rgb(var(--color-text-900))] hover:bg-[rgb(var(--color-background))]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t('accountingExceptions.links.openClient', { defaultValue: 'Open client' })}
              </Link>
            )}
            {batchHref && (
              <Link
                id="accounting-exception-open-batch-link"
                href={batchHref}
                className="inline-flex items-center gap-toolbar min-h-control-sm rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-control-x text-sm font-medium text-[rgb(var(--color-text-900))] hover:bg-[rgb(var(--color-background))]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t('accountingExceptions.links.openBatch', { defaultValue: 'Open export batch' })}
              </Link>
            )}
            {settingsHref && (
              <Link
                id="accounting-exception-open-settings-link"
                href={settingsHref}
                className="inline-flex items-center gap-toolbar min-h-control-sm rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] px-control-x text-sm font-medium text-[rgb(var(--color-text-900))] hover:bg-[rgb(var(--color-background))]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t('accountingExceptions.links.openSettings', {
                  provider: providerLabel,
                  defaultValue: 'Open {{provider}} settings',
                })}
              </Link>
            )}
          </div>
        </div>
      ) : renderForm ? (
        renderForm()
      ) : (
        <div className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-card))] p-tile text-sm text-[rgb(var(--color-text-700))]">
          {taskDetails.description || t('drawer.noAdditionalDetails', { defaultValue: 'No additional details available.' })}
        </div>
      )}
    </div>
  );
}
