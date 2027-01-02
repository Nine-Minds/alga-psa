'use client';

import type { ServiceRequestSubmissionExecutionStatus } from '@alga-psa/shared/lib/serviceRequests/executionStatus';
import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { v4 as uuidv4 } from 'uuid';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Alert, AlertDescription, AlertTitle } from '@alga-psa/ui/components/Alert';
import { ListPageHeading, ListPage } from '@alga-psa/ui/components/ListToolbar';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getContactsByClient } from '@alga-psa/clients/actions';
import type { IContact } from '@alga-psa/types';
import type { ServiceRequestPortalCatalogItem } from '../../../../lib/service-requests';
import { RequestServiceForm } from '../../../../components/service-requests/RequestServiceForm';
import { normalizeBasicFormSchema } from '../../../../lib/service-requests/formSchema';
import { PaymentLinkActions } from '../PaymentLinkActions';
import {
  getOnBehalfDefinitionFormAction,
  listOnBehalfCatalogAction,
  submitOnBehalfServiceRequestAction,
  type OnBehalfFormView,
  type OnBehalfSubmitOutcome,
} from '../onBehalfActions';

interface SubmitOnBehalfPageProps {
  /** Whether the user holds the shared MSP submit gate; without it nothing loads. */
  canSubmit: boolean;
  initialClientId: string | null;
  initialContactId: string | null;
  initialDefinitionId: string | null;
}

/** Only a succeeded request reads as a success; anything unfinished or unknown does not. */
function outcomeVariant(status: ServiceRequestSubmissionExecutionStatus): 'success' | 'warning' | 'info' {
  if (status === 'succeeded') return 'success';
  return status === 'failed' || status === 'unpaid' ? 'warning' : 'info';
}

export default function SubmitOnBehalfPage({ canSubmit, ...props }: SubmitOnBehalfPageProps) {
  const { t } = useTranslation('msp/service-requests');
  if (!canSubmit) {
    return (
      <div className="max-w-3xl">
        <Alert variant="destructive" id="service-request-submit-no-access">
          <AlertTitle>{t('submit.noAccess.title', { defaultValue: 'You cannot submit service requests' })}</AlertTitle>
          <AlertDescription>
            {t('submit.noAccess.description', {
              defaultValue:
                'Submitting a request for a client contact requires permission to create tickets and to view clients and contacts. Ask an administrator to grant access.',
            })}
          </AlertDescription>
        </Alert>
      </div>
    );
  }
  return <SubmitOnBehalfFlow {...props} />;
}

function SubmitOnBehalfFlow({
  initialClientId,
  initialContactId,
  initialDefinitionId,
}: Omit<SubmitOnBehalfPageProps, 'canSubmit'>) {
  const { t } = useTranslation('msp/service-requests');
  // Validation wording is shared with the portal form so a technician reads the same sentence a
  // client would; only the page chrome lives in msp/service-requests.
  const { t: tForm } = useTranslation('client-portal/service-requests');
  const [clientId, setClientId] = useState<string | null>(initialClientId);
  const [contactId, setContactId] = useState<string>(initialContactId ?? '');
  const [definitionId, setDefinitionId] = useState<string>(initialDefinitionId ?? '');
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [catalog, setCatalog] = useState<ServiceRequestPortalCatalogItem[] | null>(null);
  const [formView, setFormView] = useState<OnBehalfFormView | null>(null);
  const [formUnavailable, setFormUnavailable] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [outcome, setOutcome] = useState<OnBehalfSubmitOutcome | null>(null);
  // One idempotency key per rendered form attempt; double-clicks and retries resend it.
  // Use uuid v4 (backed by crypto.getRandomValues) instead of crypto.randomUUID so plain-HTTP
  // LAN/tailnet origins (non-secure contexts) do not throw on render.
  const [submissionKey, setSubmissionKey] = useState(() => uuidv4());

  // Client -> contacts. Changing the client clears everything downstream.
  useEffect(() => {
    let cancelled = false;
    setContacts([]);
    if (!clientId) return;
    getContactsByClient(clientId)
      .then((rows) => {
        if (cancelled) return;
        setContacts(rows);
        setContactId((current) => (rows.some((row) => row.contact_name_id === current) ? current : ''));
      })
      .catch(() => !cancelled && setLoadError(true));
    return () => {
      cancelled = true;
    };
  }, [clientId]);

  // Contact -> that contact's catalog. Reloaded whenever the contact changes.
  useEffect(() => {
    let cancelled = false;
    setCatalog(null);
    setLoadError(false);
    if (!clientId || !contactId) return;
    listOnBehalfCatalogAction(clientId, contactId)
      .then((items) => {
        if (cancelled) return;
        setCatalog(items);
        setDefinitionId((current) => (items.some((item) => item.definitionId === current) ? current : ''));
      })
      .catch(() => !cancelled && setLoadError(true));
    return () => {
      cancelled = true;
    };
  }, [clientId, contactId]);

  // Definition -> the shared form, rendered with the contact's identity.
  useEffect(() => {
    let cancelled = false;
    setFormView(null);
    setFormUnavailable(false);
    setOutcome(null);
    setSubmissionKey(uuidv4());
    if (!clientId || !contactId || !definitionId) return;
    getOnBehalfDefinitionFormAction(clientId, contactId, definitionId)
      .then((view) => {
        if (cancelled) return;
        setFormView(view);
        setFormUnavailable(view === null);
      })
      .catch(() => !cancelled && setLoadError(true));
    return () => {
      cancelled = true;
    };
  }, [clientId, contactId, definitionId]);

  const submit = useCallback(
    async (formData: FormData) => {
      if (!clientId || !contactId || !definitionId) return;
      setOutcome(await submitOnBehalfServiceRequestAction(clientId, contactId, definitionId, formData));
    },
    [clientId, contactId, definitionId]
  );

  // The one normalizer the portal and the form builder use, so v2 element types, settings and
  // display blocks reach the shared form exactly as the portal gives them.
  const formSchema = normalizeBasicFormSchema(formView?.form.formSchema);
  const fields = formSchema.fields;
  const rules = formView?.form.visibilityRules ?? [];

  return (
    <ListPage>
      <ListPageHeading
        title={t('submit.title', { defaultValue: 'Submit service request' })}
        subtitle={t('submit.description', {
          defaultValue: 'File a published service request for a client contact. The contact is recorded as the requester and you as the submitter.',
        })}
      />
      <div className="space-y-block">
        {outcome?.status === 'success' ? (
          <Alert variant={outcomeVariant(outcome.executionStatus)}>
            <AlertTitle>
              {outcome.executionStatus === 'failed'
                ? t('submit.failedTitle', { defaultValue: 'Request saved, but processing failed' })
                : outcome.executionStatus === 'awaiting_payment'
                  ? t('submit.awaitingPaymentTitle', { defaultValue: 'Request saved, waiting for payment' })
                  : outcome.executionStatus === 'unpaid'
                    ? t('submit.unpaidTitle', { defaultValue: 'Request saved, not paid' })
                    : outcome.executionStatus === 'cancelled'
                      ? t('submit.cancelledTitle', { defaultValue: 'This request was cancelled' })
                      : outcome.executionStatus !== 'succeeded'
                        ? t('submit.pendingTitle', { defaultValue: 'Request saved' })
                        : outcome.replayed
                          ? t('submit.alreadySubmitted', { defaultValue: 'This request was already submitted' })
                          : t('submit.submitted', { defaultValue: 'Service request submitted' })}
            </AlertTitle>
            <AlertDescription>
              {outcome.executionStatus === 'failed' ? (
                <p>
                  {t('submit.failedBody', {
                    defaultValue: "The request was saved, but processing it failed. See the request's submission details for the reason.",
                  })}
                </p>
              ) : outcome.executionStatus === 'awaiting_payment' ? (
                <div className="space-y-block">
                  <p>
                    {t('submit.awaitingPaymentBody', {
                      defaultValue: 'The order is not complete until the customer pays and the license is issued.',
                    })}
                  </p>
                  {outcome.paymentLink ? (
                    <PaymentLinkActions
                      paymentLink={outcome.paymentLink}
                      idPrefix="service-request-submit-payment-link"
                    />
                  ) : (
                    <p className="text-sm">
                      {t('submit.paymentLinkUnavailable', {
                        defaultValue:
                          "The payment link could not be loaded. Open the request's submission to try again.",
                      })}
                    </p>
                  )}
                </div>
              ) : outcome.executionStatus === 'unpaid' ? (
                <p>{t('submit.unpaidBody', { defaultValue: 'The checkout ended without payment. The request can be submitted again.' })}</p>
              ) : outcome.executionStatus === 'pending' ? (
                <p>{t('submit.pendingBody', { defaultValue: 'The request was saved and is still being processed.' })}</p>
              ) : null}
              {outcome.ticketId ? (
                <Link id="service-request-submit-ticket-link" href={`/msp/tickets/${outcome.ticketId}`} className="underline">
                  {t('submit.viewTicket', { defaultValue: 'View the ticket' })}
                </Link>
              ) : outcome.executionStatus === 'succeeded' ? (
                t('submit.noTicket', { defaultValue: 'No ticket was created for this request.' })
              ) : null}
            </AlertDescription>
          </Alert>
        ) : (
          <>
            <section className="grid gap-block md:grid-cols-3">
              <div className="space-y-fact">
                <span className="text-sm font-medium">{t('submit.client', { defaultValue: 'Client' })}</span>
                <ClientPicker
                  id="service-request-submit-client"
                  selectedClientId={clientId}
                  onSelect={(id) => {
                    setClientId(id);
                    setContactId('');
                  }}
                  filterState="active"
                  onFilterStateChange={() => {}}
                  clientTypeFilter="all"
                  onClientTypeFilterChange={() => {}}
                  placeholder={t('submit.clientPlaceholder', { defaultValue: 'Select client' })}
                />
              </div>
              <div className="space-y-fact">
                <span className="text-sm font-medium">{t('submit.contact', { defaultValue: 'Requester (contact)' })}</span>
                <ContactPicker
                  id="service-request-submit-contact"
                  contacts={contacts}
                  value={contactId}
                  onValueChange={setContactId}
                  clientId={clientId ?? undefined}
                  disabled={!clientId}
                  placeholder={t('submit.contactPlaceholder', { defaultValue: 'Select contact' })}
                />
              </div>
              <div className="space-y-fact">
                <span className="text-sm font-medium">{t('submit.definition', { defaultValue: 'Service request' })}</span>
                <CustomSelect
                  id="service-request-submit-definition"
                  value={definitionId}
                  onValueChange={setDefinitionId}
                  disabled={!contactId || catalog === null}
                  placeholder={t('submit.definitionPlaceholder', { defaultValue: 'Select a service request' })}
                  options={(catalog ?? []).map((item) => ({ value: item.definitionId, label: item.title }))}
                />
              </div>
            </section>

            {loadError && (
              <Alert variant="destructive">
                <AlertDescription>
                  {t('submit.loadError', { defaultValue: 'Unable to load service requests for this contact.' })}
                </AlertDescription>
              </Alert>
            )}
            {catalog !== null && catalog.length === 0 && (
              <p className="text-sm text-[rgb(var(--color-text-600))]">
                {t('submit.emptyCatalog', { defaultValue: 'This contact cannot see any published service requests.' })}
              </p>
            )}
            {formUnavailable && (
              <Alert variant="destructive">
                <AlertDescription>
                  {t('submit.notAvailable', { defaultValue: 'This service request is not available to this contact.' })}
                </AlertDescription>
              </Alert>
            )}
            {outcome?.status === 'error' && (
              <Alert variant="destructive">
                <AlertTitle>{t('submit.unableToSubmit', { defaultValue: 'Unable to submit' })}</AlertTitle>
                <AlertDescription>{outcome.message}</AlertDescription>
              </Alert>
            )}

            {formView && clientId && contactId && (
              <section className="rounded border p-tile bg-[rgb(var(--color-border-100))] space-y-head">
                <h2 className="text-base font-semibold">{formView.form.title}</h2>
                {formView.form.description && (
                  <p className="text-sm text-[rgb(var(--color-text-700))]">{formView.form.description}</p>
                )}
                {fields.length === 0 ? (
                  <p className="text-sm text-[rgb(var(--color-text-600))]">
                    {t('submit.noFields', { defaultValue: 'This request has no fields.' })}
                  </p>
                ) : (
                  <RequestServiceForm
                    action={submit}
                    fields={fields}
                    settings={formSchema.settings}
                    initialValues={formView.form.initialValues}
                    lookupOptions={formView.lookupOptions ?? {}}
                    visibility={{
                      enabled: rules.length > 0,
                      rules,
                      context: formView.visibilityContext,
                    }}
                    clientSubmissionKey={submissionKey}
                    equipmentItems={formView.form.equipmentItems}
                    labels={{
                      selectPlaceholder: t('submit.selectOption', { defaultValue: 'Select an option' }),
                      submit: t('submit.submit', { defaultValue: 'Submit request' }),
                      requiredField: t('submit.requiredField', { defaultValue: 'This field is required' }),
                      validation: {
                        type: tForm('detail.validation.type'),
                        minLength: tForm('detail.validation.minLength'),
                        maxLength: tForm('detail.validation.maxLength'),
                        pattern: tForm('detail.validation.pattern'),
                        min: tForm('detail.validation.min'),
                        max: tForm('detail.validation.max'),
                        minDate: tForm('detail.validation.minDate'),
                        maxDate: tForm('detail.validation.maxDate'),
                        minSelected: tForm('detail.validation.minSelected'),
                        maxSelected: tForm('detail.validation.maxSelected'),
                        equipment: tForm('detail.validation.equipment'),
                      },
                      equipment: {
                        none: tForm('detail.equipment.none'),
                        available: tForm('detail.equipment.available'),
                        unavailable: tForm('detail.equipment.unavailable'),
                        availableCount: tForm('detail.equipment.availableCount'),
                      },
                    }}
                  />
                )}
              </section>
            )}
          </>
        )}
      </div>
    </ListPage>
  );
}
