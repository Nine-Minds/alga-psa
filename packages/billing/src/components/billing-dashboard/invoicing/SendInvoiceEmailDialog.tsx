'use client';

import { InvoiceDeliveryOutcomes } from '@alga-psa/jobs/components/InvoiceDeliveryOutcomes';
import React, { useState, useEffect } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { useFeatureFlag } from '@alga-psa/ui/hooks/useFeatureFlag';
import { buildSenderOptions, DEFAULT_SENDER_SELECTION, senderIdForSend } from '@alga-psa/email/senderSelection';
import { listSelectableSenders } from '@alga-psa/email/senderActions';
import { Mail, User, Building, AlertCircle, CheckCircle, Loader2, FileText, Layers } from 'lucide-react';
import {
  getInvoiceEmailRecipientAction,
  InvoiceEmailRecipientInfo,
  scheduleInvoiceEmailAction,
  sendInvoiceEmailAction
} from '@alga-psa/billing/actions/invoiceJobActions';
import type { InvoiceCopyOptions, InvoiceEmailDeliveryMode } from '@alga-psa/billing/lib/invoiceEmailJobPayload';
import { isValidEmail } from '@alga-psa/core';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from 'react-i18next';
import { InvoiceEmailCopies } from './InvoiceEmailCopies';

interface SendInvoiceEmailDialogProps {
  isOpen: boolean;
  onClose: () => void;
  invoiceIds: string[];
  onSuccess?: () => void;
}

export const SendInvoiceEmailDialog: React.FC<SendInvoiceEmailDialogProps> = ({
  isOpen,
  onClose,
  invoiceIds,
  onSuccess
}) => {
  const { t } = useTranslation('msp/invoicing');
  const { enabled: algaPayEnabled, loading: algaPayLoading } = useFeatureFlag('alga-pay', {
    defaultValue: false,
  });
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [deliveryResults, setDeliveryResults] = useState<Parameters<typeof InvoiceDeliveryOutcomes>[0]['summary']>();
  useEffect(() => {
    if (!isOpen) setDeliveryResults(undefined);
  }, [isOpen]);
  const [recipients, setRecipients] = useState<InvoiceEmailRecipientInfo[]>([]);
  const [errors, setErrors] = useState<Array<{ invoiceId: string; error: string; messageKey?: string }>>([]);
  const [customMessage, setCustomMessage] = useState('');
  const [senders, setSenders] = useState<Array<{ sender_id: string; email_address: string; display_name: string | null }>>([]);
  const [effectiveSenderAddress, setEffectiveSenderAddress] = useState('');
  const [senderId, setSenderId] = useState(DEFAULT_SENDER_SELECTION);
  const [deliveryMode, setDeliveryMode] = useState<InvoiceEmailDeliveryMode>('automatic');
  const [isResend, setIsResend] = useState(false);
  // Per invoice, for this send only: dropped copies and added addresses, and an address not added yet.
  const [copyOptions, setCopyOptions] = useState<InvoiceCopyOptions>({});
  const [copyDrafts, setCopyDrafts] = useState<Record<string, string>>({});

  const getRecipientSourceLabel = (source: InvoiceEmailRecipientInfo['recipientSource']) => {
    switch (source) {
      // A segmented client's invoice goes to the profile's own AP identity —
      // saying so is the difference between a right address and a suspicious one.
      case 'profile_billing_contact':
      case 'profile_billing_email':
      case 'profile_location':
        return t('sendEmail.recipients.billingProfile', { defaultValue: 'Billing profile' });
      case 'billing_contact':
        return t('sendEmail.recipients.billingContact', { defaultValue: 'Billing contact' });
      case 'billing_email':
        return t('sendEmail.recipients.billingEmail', { defaultValue: 'Billing email' });
      case 'billing_location':
      case 'default_location':
      case 'client_email':
        return t('sendEmail.recipients.clientEmail', { defaultValue: 'Client email' });
      case 'none':
      default:
        return t('sendEmail.recipients.noEmailFound', { defaultValue: 'No email found' });
    }
  };

  useEffect(() => {
    if (isOpen && invoiceIds.length > 0 && !algaPayLoading) {
      loadRecipientInfo();
    }
  }, [isOpen, invoiceIds, algaPayLoading, algaPayEnabled]);

  const loadRecipientInfo = async () => {
    setLoading(true);
    try {
      const result = await getInvoiceEmailRecipientAction(invoiceIds);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setRecipients([]);
        setErrors([{ invoiceId: 'unknown', error: getErrorMessage(result) }]);
        return;
      }
      setRecipients(result.recipients);
      setErrors(result.errors);
      try {
        const selectable = await listSelectableSenders({ mailClass: 'billing' });
        setSenders(selectable.senders);
        setEffectiveSenderAddress(selectable.effectiveSenderAddress);
      } catch (senderError) {
        if (!algaPayEnabled) {
          throw senderError;
        }
        // When AlgaPay is enabled, tenants without configured local outbound email
        // settings can still deliver invoices via AlgaPay delegated delivery.
        setSenders([]);
        setEffectiveSenderAddress('');
      }
      setSenderId(DEFAULT_SENDER_SELECTION);
      setDeliveryMode('automatic');
      setIsResend(false);
      setCopyOptions({});
      setCopyDrafts({});
    } catch (error) {
      const fallbackError = t('sendEmail.errors.loadRecipients', { defaultValue: 'Failed to load recipient info' });
      handleError(error, fallbackError);
      setErrors([{ invoiceId: 'unknown', error: fallbackError }]);
    } finally {
      setLoading(false);
    }
  };

  const isAlgaPayDelivery = (recipient: InvoiceEmailRecipientInfo) =>
    algaPayEnabled
    && (deliveryMode === 'delegated'
      || (deliveryMode === 'automatic' && recipient.existingDeliveryOwner === 'algapay'));

  const algaPayCopiesNote = t('sendEmail.copies.algaPayNote', {
    defaultValue: 'Copies are not sent when AlgaPay delivers the invoice.',
  });

  /**
   * What to tell the server about copies: nothing when nobody changed them. An address left in the
   * input counts as added; null means one of them is not an address and the send must wait.
   */
  const copyArgs = (sending: InvoiceEmailRecipientInfo[]): [] | [InvoiceCopyOptions] | null => {
    const options: InvoiceCopyOptions = {};
    for (const recipient of sending) {
      if (isAlgaPayDelivery(recipient)) continue;
      const { excludeRecipientIds = [], extra = [] } = copyOptions[recipient.invoiceId] ?? {};
      const draft = copyDrafts[recipient.invoiceId]?.trim();
      if (draft && !isValidEmail(draft)) {
        toast.error(t('errors.copies.invalidEmail', {
          email: draft,
          defaultValue: '"{{email}}" is not a valid email address.',
        }));
        return null;
      }
      const allExtra = draft ? [...extra, { email: draft }] : extra;
      if (excludeRecipientIds.length || allExtra.length) {
        options[recipient.invoiceId] = {
          ...(excludeRecipientIds.length ? { excludeRecipientIds } : {}),
          ...(allExtra.length ? { extra: allExtra } : {}),
        };
      }
    }
    return Object.keys(options).length ? [options] : [];
  };

  const handleSend = async () => {
    const validRecipients = recipients.filter(r => r.recipientEmail && r.invoiceStatus !== 'cancelled');
    if (validRecipients.length === 0) {
      toast.error(t('sendEmail.toasts.noValidRecipients', { defaultValue: 'No valid recipients found' }));
      return;
    }
    const copies = copyArgs(validRecipients);
    if (!copies) return;

    setSending(true);
    const toastId = toast.loading(t('sendEmail.actions.sending', {
      count: validRecipients.length,
      defaultValue:
        validRecipients.length === 1
          ? `Sending ${validRecipients.length} invoice...`
          : `Sending ${validRecipients.length} invoices...`,
    }));

    try {
      const result = algaPayEnabled
        ? await sendInvoiceEmailAction(
            validRecipients.map(r => r.invoiceId),
            customMessage.trim() || undefined,
            senderIdForSend(senderId),
            { deliveryMode, ...(isResend ? { isResend: true } : {}) },
            ...copies,
          )
        : await sendInvoiceEmailAction(
            validRecipients.map(r => r.invoiceId),
            customMessage.trim() || undefined,
            senderIdForSend(senderId),
            ...(copies.length ? [undefined, ...copies] as const : []),
          );
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result), { id: toastId });
        return;
      }

      // Automatic delivery can hand an invoice to AlgaPay after the dialog showed its copies.
      const copiesNotSent = result.results.some((sent) =>
        sent.deliveryOwner === 'algapay'
        && validRecipients.some((recipient) =>
          recipient.invoiceNumber === sent.invoiceNumber
          && !isAlgaPayDelivery(recipient)
          && (copies[0]?.[recipient.invoiceId]?.extra?.length
            || recipient.copies.some((copy) => copy.status === 'send'))));
      if (copiesNotSent) toast(algaPayCopiesNote);

      const unpublishedInvoices = result.results.filter((sent) => sent.publicationError);
      if (unpublishedInvoices.length > 0) {
        toast(t('sendEmail.toasts.pdfPublicationFailed', {
          invoices: unpublishedInvoices.map(({ invoiceNumber }) => invoiceNumber).join(', '),
          defaultValue: 'Email sent. The client portal could not publish the PDF for {{invoices}}.',
        }));
      }

      if (result.results.length > 1 || result.results.some((sent) => sent.finalizationPending || sent.manualReconciliationReference || sent.guidance || sent.suppressed)) {
        toast.dismiss(toastId);
        setDeliveryResults({
          successCount: result.successCount,
          pendingCount: result.pendingCount,
          failureCount: result.failureCount,
          uncertainCount: result.uncertainCount,
          suppressedCount: result.suppressedCount,
          results: result.results.map((sent) => ({
            invoiceNumber: sent.invoiceNumber,
            status: sent.success ? 'sent' : sent.pending ? 'pending' : sent.uncertain ? 'uncertain' : sent.suppressed ? 'suppressed' : 'failed',
            finalizationPending: sent.finalizationPending,
            manualReconciliationReference: sent.manualReconciliationReference,
            guidance: sent.guidance,
          })),
        });
        if (result.successCount || result.pendingCount) onSuccess?.();
        return;
      }

      if (result.uncertainCount > 0) {
        toast(t('sendEmail.toasts.deliveryUnconfirmed', {
          count: result.uncertainCount,
          defaultValue: 'Delivery unconfirmed for {{count}} invoice(s). Check delivery before sending again.',
        }));
      }
      if (result.pendingCount > 0 || result.uncertainCount > 0) {
        toast(t('sendEmail.toasts.deliverySummary', {
          successCount: result.successCount,
          pendingCount: result.pendingCount,
          failureCount: result.failureCount,
          defaultValue: '{{successCount}} sent, {{pendingCount}} pending delivery, {{failureCount}} failed',
        }), { id: toastId });
        onSuccess?.();
        onClose();
      } else if (result.failureCount === 0) {
        toast.success(t('sendEmail.toasts.sentSuccess', {
          count: result.successCount,
          defaultValue:
            result.successCount === 1
              ? `${result.successCount} invoice sent successfully`
              : `${result.successCount} invoices sent successfully`,
        }), { id: toastId });
        onSuccess?.();
        onClose();
      } else if (result.successCount === 0) {
        // A server refusal carries its own readable sentence; show it, not a generic failure.
        const refusal = result.results.find((r) => r.ok === false && r.reason);
        if (refusal) {
          if (refusal.reason === 'invoice-cancelled') {
            toast.error(
              t('sendEmail.invoiceCancelledRefusal', {
                defaultValue: 'This invoice has been voided, so it cannot be emailed.',
              }),
              { id: toastId },
            );
            return;
          }
          toast.error(
            refusal.messageKey
              ? t(refusal.messageKey, { defaultValue: refusal.error || '' })
              : refusal.error || t('sendEmail.errors.sendFailed', { defaultValue: 'Failed to send emails' }),
            { id: toastId },
          );
          return;
        }
        toast.error(t('sendEmail.toasts.sentFailure', {
          count: result.failureCount,
          defaultValue:
            result.failureCount === 1
              ? `Failed to send ${result.failureCount} invoice`
              : `Failed to send ${result.failureCount} invoices`,
        }), { id: toastId });
      } else {
        toast.success(t('sendEmail.toasts.sentPartial', {
          successCount: result.successCount,
          failureCount: result.failureCount,
          defaultValue: `${result.successCount} sent, ${result.failureCount} failed`,
        }), { id: toastId });
        onSuccess?.();
        onClose();
      }
    } catch (error) {
      toast.dismiss(toastId);
      handleError(error, t('sendEmail.errors.sendFailed', { defaultValue: 'Failed to send emails' }));
    } finally {
      setSending(false);
    }
  };

  const handleSchedule = async () => {
    const validRecipients = recipients.filter((r) => r.recipientEmail && r.invoiceStatus !== 'cancelled');
    const validInvoiceIds = validRecipients.map((r) => r.invoiceId);
    if (validInvoiceIds.length === 0) return;
    const copies = copyArgs(validRecipients);
    if (!copies) return;

    setSending(true);
    const toastId = toast.loading(t('sendEmail.actions.scheduling', { defaultValue: 'Scheduling...' }));
    try {
      const result = algaPayEnabled
        ? await scheduleInvoiceEmailAction(validInvoiceIds, senderIdForSend(senderId), {
            deliveryMode,
            ...(isResend ? { isResend: true } : {}),
          }, ...copies)
        : await scheduleInvoiceEmailAction(
            validInvoiceIds,
            senderIdForSend(senderId),
            ...(copies.length ? [undefined, ...copies] as const : []),
          );
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        toast.error(getErrorMessage(result), { id: toastId });
        return;
      }
      if ('jobId' in result) {
        toast.success(t('sendEmail.toasts.scheduled', { defaultValue: 'Invoice email scheduled' }), { id: toastId });
        onSuccess?.();
        onClose();
      } else {
        toast.error(t('sendEmail.errors.scheduleFailed', { defaultValue: 'Failed to schedule invoice email' }), { id: toastId });
      }
    } catch (error) {
      toast.dismiss(toastId);
      handleError(error, t('sendEmail.errors.scheduleFailed', { defaultValue: 'Failed to schedule invoice email' }));
    } finally {
      setSending(false);
    }
  };

  const validRecipientCount = recipients.filter(r => r.recipientEmail && r.invoiceStatus !== 'cancelled').length;
  const invalidRecipientCount = recipients.filter(r => !r.recipientEmail && r.invoiceStatus !== 'cancelled').length;
  const resolvedFromEmail = senderId === DEFAULT_SENDER_SELECTION
    ? effectiveSenderAddress || recipients[0]?.fromEmail
    : senders.find(sender => sender.sender_id === senderId)?.email_address || recipients[0]?.fromEmail;

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('sendEmail.title', { defaultValue: 'Send invoice email' })}
      id="send-invoice-email-dialog"
      className="max-w-2xl"
      footer={deliveryResults ? (
        <Button id="close-invoice-delivery-results" onClick={onClose}>
          {t('sendEmail.outcomes.close', { defaultValue: 'Close' })}
        </Button>
      ) : (
        <div className="flex justify-end space-x-2">
          <Button
            id="send-invoice-email-cancel"
            variant="outline"
            onClick={onClose}
            disabled={sending}
          >
            {t('sendEmail.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id="schedule-invoice-email"
            variant="outline"
            onClick={handleSchedule}
            disabled={loading || sending || validRecipientCount === 0}
          >
            {sending ? t('sendEmail.actions.scheduling', { defaultValue: 'Scheduling...' }) : t('sendEmail.actions.schedule', { defaultValue: 'Schedule' })}
          </Button>
          <Button
            id="send-invoice-email-send"
            onClick={handleSend}
            disabled={loading || sending || validRecipientCount === 0}
          >
            {sending ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                {t('sendEmail.actions.sending', {
                  count: Math.max(validRecipientCount, 1),
                  defaultValue:
                    validRecipientCount === 1
                      ? `Sending ${Math.max(validRecipientCount, 1)} invoice...`
                      : `Sending ${Math.max(validRecipientCount, 1)} invoices...`,
                })}
              </>
            ) : (
              <>
                <Mail className="h-4 w-4 mr-2" />
                {validRecipientCount > 0
                  ? t('sendEmail.actions.send', {
                      count: validRecipientCount,
                      defaultValue:
                        validRecipientCount === 1
                          ? `Send ${validRecipientCount} Email`
                          : `Send ${validRecipientCount} Emails`,
                    })
                  : t('sendEmail.actions.sendFallback', { defaultValue: 'Send email' })}
              </>
            )}
          </Button>
        </div>
      )}
    >
      {deliveryResults ? <InvoiceDeliveryOutcomes summary={deliveryResults} /> : loading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-8 w-8 animate-spin text-primary-500" />
          <span className="ml-3 text-muted-foreground">
            {t('sendEmail.loading', { defaultValue: 'Loading recipient information...' })}
          </span>
        </div>
      ) : (
        <div className="space-y-6">
          {senders.length > 1 && (!algaPayEnabled || deliveryMode !== 'delegated') && (
            <div className="space-y-2">
              <label htmlFor="invoice-email-sender-select" className="text-sm font-medium">
                {t('sendEmail.fields.from', { defaultValue: 'From' })}
              </label>
              <CustomSelect
                id="invoice-email-sender-select"
                value={senderId}
                onValueChange={setSenderId}
                options={buildSenderOptions(senders, effectiveSenderAddress, t('sendEmail.fields.useDefault', { defaultValue: 'Use default sender' }))}
              />
            </div>
          )}
          {algaPayEnabled && (
            <div className="space-y-3">
              <div className="space-y-2">
                <label htmlFor="invoice-email-delivery-mode-select" className="text-sm font-medium">
                  {t('sendEmail.deliveryMode.label', { defaultValue: 'Delivery method' })}
                </label>
                <CustomSelect
                  id="invoice-email-delivery-mode-select"
                  value={deliveryMode}
                  onValueChange={(value) => setDeliveryMode(value as InvoiceEmailDeliveryMode)}
                  options={[
                    {
                      value: 'automatic',
                      label: t('sendEmail.deliveryMode.automatic', {
                        defaultValue: 'Automatic (prefer local sender)',
                      }),
                    },
                    {
                      value: 'local',
                      label: t('sendEmail.deliveryMode.local', {
                        defaultValue: 'Local email sender',
                      }),
                    },
                    {
                      value: 'delegated',
                      label: t('sendEmail.deliveryMode.delegated', {
                        defaultValue: 'AlgaPay delegated delivery',
                      }),
                    },
                    {
                      value: 'nonpayment',
                      label: t('sendEmail.deliveryMode.nonpayment', {
                        defaultValue: 'Local email without payment link',
                      }),
                    },
                  ]}
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor="invoice-email-resend-checkbox"
                  className="flex items-center gap-2 text-sm font-medium cursor-pointer"
                >
                  <input
                    id="invoice-email-resend-checkbox"
                    type="checkbox"
                    checked={isResend}
                    onChange={(event) => setIsResend(event.target.checked)}
                    className="h-4 w-4 rounded border-[rgb(var(--color-border-300))] text-primary-600 focus:ring-primary-500"
                  />
                  <span>
                    {t('sendEmail.resend.label', {
                      defaultValue: 'Send as intentional resend (issues a new delivery)',
                    })}
                  </span>
                </label>
                <p className="text-xs text-muted-foreground pl-6">
                  {t('sendEmail.resend.hint', {
                    defaultValue: 'Leave unchecked to safely retry without duplicating an already-sent invoice.',
                  })}
                </p>
              </div>
            </div>
          )}
          {/* Summary */}
          <div className="bg-muted rounded-lg p-4">
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-2">
                <Mail className="h-5 w-5 text-primary-500" />
                <span className="font-medium">
                  {t('sendEmail.summary.invoices', {
                    count: invoiceIds.length,
                    defaultValue:
                      invoiceIds.length === 1
                        ? `${invoiceIds.length} Invoice`
                        : `${invoiceIds.length} Invoices`,
                  })}
                </span>
              </div>
              {validRecipientCount > 0 && (
                <div className="flex items-center gap-2 text-green-600">
                  <CheckCircle className="h-4 w-4" />
                  <span>
                    {t('sendEmail.summary.readyToSend', {
                      count: validRecipientCount,
                      defaultValue: `${validRecipientCount} ready to send`,
                    })}
                  </span>
                </div>
              )}
              {invalidRecipientCount > 0 && (
                <div className="flex items-center gap-2 text-amber-600">
                  <AlertCircle className="h-4 w-4" />
                  <span>
                    {t('sendEmail.summary.missingEmail', {
                      count: invalidRecipientCount,
                      defaultValue: `${invalidRecipientCount} missing email`,
                    })}
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Recipients List */}
          <div className="space-y-3">
            <h3 className="text-sm font-medium text-[rgb(var(--color-text-700))]">
              {t('sendEmail.recipients.title', { defaultValue: 'Recipients' })}
            </h3>
            <div className="max-h-64 overflow-y-auto space-y-2">
              {recipients.map((recipient) => (
                <div
                  key={recipient.invoiceId}
                  className={`border rounded-lg p-4 ${
                    recipient.recipientEmail && recipient.invoiceStatus !== 'cancelled'
                      ? 'border-[rgb(var(--color-border-200))] bg-card'
                      : 'border-warning/30 bg-warning/10'
                  }`}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex-1">
                      {/* Invoice Info */}
                      <div className="flex items-center gap-2 mb-2">
                        <FileText className="h-4 w-4 text-muted-foreground" />
                        <span className="font-medium">{recipient.invoiceNumber}</span>
                        <span className="text-muted-foreground">-</span>
                        <span className="font-medium text-primary-600">{recipient.totalAmount}</span>
                      </div>

                      {/* Client */}
                      <div className="flex items-center gap-2 text-sm text-muted-foreground mb-1">
                        <Building className="h-4 w-4 text-muted-foreground" />
                        <span>{recipient.clientName}</span>
                      </div>

                      {/* Which profile this invoice bills. The address below is
                          the profile's when it carries one, so naming the
                          profile is what makes a surprising address legible.
                          Hidden for an unsegmented client (D6). */}
                      {recipient.clientHasMultipleBillingProfiles ? (
                        <div
                          className="flex items-center gap-2 text-sm text-muted-foreground mb-1"
                          data-automation-id={`send-invoice-billing-profile-${recipient.invoiceId}`}
                        >
                          <Layers className="h-4 w-4 text-muted-foreground" />
                          <span>
                            {t('sendEmail.recipients.billingProfileNamed', {
                              defaultValue: 'Billing profile: {{name}}',
                              name: recipient.billingProfileName
                                || t('sendEmail.recipients.billingProfileDefault', {
                                  defaultValue: "the client's default profile",
                                }),
                            })}
                          </span>
                        </div>
                      ) : null}

                      {/* Recipient */}
                      {recipient.invoiceStatus === 'cancelled' ? (
                        <div className="flex items-center gap-2 text-sm text-warning">
                          <AlertCircle className="h-4 w-4" />
                          <span>
                            {t('sendEmail.invoiceCancelledRefusal', {
                              defaultValue: 'This invoice has been voided, so it cannot be emailed.',
                            })}
                          </span>
                        </div>
                      ) : recipient.recipientEmail ? (
                        <div className="flex items-center gap-2 text-sm">
                          <User className="h-4 w-4 text-muted-foreground" />
                          <span className="font-medium">{recipient.recipientName}</span>
                          <span className="text-muted-foreground">&lt;{recipient.recipientEmail}&gt;</span>
                          <span className="text-xs px-2 py-0.5 rounded-full bg-muted text-muted-foreground">
                            {getRecipientSourceLabel(recipient.recipientSource)}
                          </span>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2 text-sm text-warning">
                          <AlertCircle className="h-4 w-4" />
                          <span>
                            {t('sendEmail.recipients.notConfigured', {
                              defaultValue: 'No email address is configured for this client.',
                            })}
                          </span>
                        </div>
                      )}

                      {recipient.recipientEmail && recipient.invoiceStatus !== 'cancelled' ? (
                        isAlgaPayDelivery(recipient) ? (
                          <p className="mt-1 text-xs text-muted-foreground">{algaPayCopiesNote}</p>
                        ) : (
                          <InvoiceEmailCopies
                            invoiceId={recipient.invoiceId}
                            toEmail={recipient.recipientEmail}
                            copies={recipient.copies}
                            overrides={copyOptions[recipient.invoiceId] ?? {}}
                            onChange={(overrides) =>
                              setCopyOptions((current) => ({ ...current, [recipient.invoiceId]: overrides }))}
                            draft={copyDrafts[recipient.invoiceId] ?? ''}
                            onDraftChange={(draft) =>
                              setCopyDrafts((current) => ({ ...current, [recipient.invoiceId]: draft }))}
                          />
                        )
                      ) : null}

                      {recipient.invoiceStatus === 'paid' ? (
                        <div className="flex items-center gap-2 text-sm text-muted-foreground mt-1">
                          <CheckCircle className="h-4 w-4" />
                          <span>
                            {t('sendEmail.paidReceiptNotice', {
                              defaultValue: 'This invoice is paid — the email will be sent as a paid receipt.',
                            })}
                          </span>
                        </div>
                      ) : null}

                      {algaPayEnabled && recipient.existingDeliveryStatus ? (
                        <div
                          className="text-xs text-muted-foreground mt-1"
                          data-automation-id={`send-invoice-delivery-status-${recipient.invoiceId}`}
                        >
                          {t('sendEmail.resend.previousDelivery', {
                            status: recipient.existingDeliveryStatus,
                            defaultValue: `Previous delivery status: ${recipient.existingDeliveryStatus}`,
                          })}
                        </div>
                      ) : null}

                      {/* Due Date */}
                      {recipient.dueDate && (
                        <div className="text-xs text-muted-foreground mt-1">
                          {t('sendEmail.fields.due', { defaultValue: 'Due' })}: {recipient.dueDate}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}

              {/* Errors */}
              {errors.map((error, index) => (
                <div
                  key={`error-${index}`}
                  className="border border-destructive/30 bg-destructive/10 rounded-lg p-4"
                >
                  <div className="flex items-center gap-2 text-sm text-destructive">
                    <AlertCircle className="h-4 w-4" />
                    <span>
                      {error.messageKey
                        ? t(error.messageKey, { defaultValue: error.error })
                        : error.error}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Custom Message (Optional) */}
          <div className="space-y-2">
            <label className="text-sm font-medium text-[rgb(var(--color-text-700))]">
              {t('sendEmail.fields.additionalMessage', { defaultValue: 'Additional message' })}
            </label>
            <textarea
              value={customMessage}
              onChange={(e) => setCustomMessage(e.target.value)}
              placeholder={t('sendEmail.fields.additionalMessagePlaceholder', {
                defaultValue: 'Add a personal note to include in the email...',
              })}
              className="w-full px-3 py-2 border border-[rgb(var(--color-border-300))] rounded-md text-sm focus:ring-primary-500 focus:border-primary-500"
              rows={3}
            />
          </div>

          {/* Email Preview Info */}
          <div className="text-sm text-muted-foreground bg-blue-50 border border-blue-100 rounded-lg p-3">
            <p className="flex items-start gap-2">
              <Mail className="h-4 w-4 mt-0.5 text-blue-500" />
              <span>
                {t('sendEmail.preview', {
                  fromEmail: resolvedFromEmail || t('sendEmail.values.defaultFromEmail', { defaultValue: 'noreply@example.com' }),
                  companyName: recipients[0]?.companyName || t('sendEmail.values.defaultCompanyName', { defaultValue: 'Your Company' }),
                  defaultValue: `Emails will be sent from ${resolvedFromEmail || 'noreply@example.com'} on behalf of ${recipients[0]?.companyName || 'Your Company'}. Each invoice will be attached as a PDF.`,
                })}
              </span>
            </p>
          </div>
        </div>
      )}

    </Dialog>
  );
};
