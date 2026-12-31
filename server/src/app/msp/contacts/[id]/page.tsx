import { cache } from 'react';
import { notFound } from 'next/navigation';
import { ContactBentoLayout } from '@alga-psa/clients';
import { ContactAssetsSection } from '@alga-psa/assets/components/ContactAssetsSection';
import type { IDocument } from '@alga-psa/types';
import { getCurrentUser } from '@alga-psa/user-composition/actions';
import { getDocumentsByEntity } from '@alga-psa/documents/actions/documentActions';
import { isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  getContactByContactNameId,
  getContactPortalSummary,
  getContactRelatedWork,
  getContactStats,
  getContactTicketsSummary,
  getInteractionsForEntity,
} from '@alga-psa/clients/actions';
import { getClientById } from '@alga-psa/clients/actions';
import { checkCurrentUserPermission, getContactPortalPermissions } from '@alga-psa/auth/actions';
import { buildCreateTicketHref } from '@alga-psa/tickets/lib/createTicketRoute';
import { findTagsByEntityIds, isTagActionError } from '@alga-psa/tags/actions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { RecordPage } from '@alga-psa/ui/components/RecordPage';
import { AIChatContextBoundary } from '@product/chat/context';
import { ContactMarketingGate } from '@/components/marketing/ContactMarketingGate';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getCurrentTenantProduct } from '@/lib/productAccess';
import { currentUserCanSubmitOnBehalf } from '@/lib/service-requests/mspSubmitAccess';
import { buildMspSubmitServiceRequestHref } from '@/lib/service-requests/mspSubmitRoute';
import type { Metadata } from 'next';

const getCachedContact = cache((id: string) => getContactByContactNameId(id));

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  try {
    const { id } = await params;
    const contact = await getCachedContact(id);
    if (contact) {
      return { title: contact.full_name };
    }
  } catch (error) {
    console.error('[generateMetadata] Failed to fetch contact title:', error);
  }
  const { t } = await getServerTranslation(undefined, 'metadata');
  return { title: t('msp.contacts.detail.fallbackTitle', { defaultValue: 'Contact details' }) };
}

interface ContactDetailPageProps {
  params: Promise<{ id: string }>;
}

async function settledValue<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    console.error('[contact-bento] Optional data fetch failed:', error);
    return fallback;
  }
}

const ContactDetailPage = async ({ params }: ContactDetailPageProps) => {
  const { id } = await params;
  const { t } = await getServerTranslation(undefined, 'common');
  const isAlgaDesk = (await getCurrentTenantProduct()) === 'algadesk';

  try {
    // Fetch user data first for authorization
    const currentUser = await getCurrentUser();
    if (!currentUser) {
      return (
        <RecordPage>
          <Alert variant="destructive">
            <AlertDescription>
              <p className="font-semibold">{t('status.error')}</p>
              <p>{t('pages.errors.userNotAuthenticated')}</p>
            </AlertDescription>
          </Alert>
        </RecordPage>
      );
    }

    // Fetch contact data (uses React.cache — deduped with generateMetadata)
    const contact = await getCachedContact(id);
    if (!contact) {
      return notFound();
    }

    const [contactClient, permissions, canUpdateContact, documentsResponse, interactions, tags, stats, ticketsSummary, relatedWork, portalSummary] = await Promise.all([
      contact.client_id ? settledValue(getClientById(contact.client_id), null) : Promise.resolve(null),
      getContactPortalPermissions(),
      settledValue(checkCurrentUserPermission('contact', 'update'), false),
      isAlgaDesk ? Promise.resolve([]) : settledValue(getDocumentsByEntity(id, 'contact'), [] as any),
      settledValue(getInteractionsForEntity(id, 'contact'), []),
      settledValue(findTagsByEntityIds([id], 'contact'), []),
      settledValue(getContactStats(id), null),
      settledValue(getContactTicketsSummary(id), null),
      isAlgaDesk ? Promise.resolve(null) : settledValue(getContactRelatedWork(id), null),
      settledValue(getContactPortalSummary(id), null),
    ]);

    let documents: IDocument[] = [];
    if (!isActionPermissionError(documentsResponse)) {
      documents = Array.isArray(documentsResponse)
        ? documentsResponse
        : documentsResponse.documents || [];
    }
    const safeTags = isTagActionError(tags) ? [] : tags;
    if (isTagActionError(tags)) {
      console.error('[contact-bento] Optional tag fetch failed:', tags);
    }

    const canSubmitServiceRequest = await currentUserCanSubmitOnBehalf();

    return (
      <AIChatContextBoundary
        value={{
          pathname: `/msp/contacts/${id}`,
          screen: {
            key: 'contacts.detail',
            label: 'Contact Details',
          },
          record: {
            type: 'contact',
            id,
          },
        }}
      >
        <RecordPage>
          <ContactBentoLayout
            contact={contact}
            clientName={contactClient?.client_name ?? null}
            documents={documents}
            showDocuments={!isAlgaDesk}
            showRelatedWork={!isAlgaDesk}
            interactions={interactions}
            tags={safeTags}
            stats={stats}
            ticketsSummary={ticketsSummary}
            relatedWork={relatedWork}
            portalSummary={portalSummary}
            newTicketHref={buildCreateTicketHref({
              contact: { id: contact.contact_name_id, name: contact.full_name },
              ...(contact.client_id
                ? {
                    client: {
                      id: contact.client_id,
                      name: contactClient?.client_name ?? '',
                    },
                  }
                : {}),
            })}
            submitServiceRequestHref={
              canSubmitServiceRequest && contact.client_id
                ? buildMspSubmitServiceRequestHref({ clientId: contact.client_id, contactId: contact.contact_name_id })
                : undefined
            }
            assetsSlot={
              isAlgaDesk ? null : <ContactAssetsSection contactId={contact.contact_name_id} />
            }
            userId={currentUser.user_id}
            userPermissions={permissions}
            canUpdateContact={canUpdateContact}
          />
          {/* Marketing-module surface; self-gates on the marketing-module flag. */}
          <ContactMarketingGate contactId={id} />
        </RecordPage>
      </AIChatContextBoundary>
    );
  } catch (error) {
    console.error(`Error fetching data for contact with id ${id}:`, error);
    return (
      <RecordPage>
        <Alert variant="destructive">
          <AlertDescription>
            <p className="font-semibold">{t('pages.errors.contactLoadError', { defaultValue: 'Error loading contact' })}</p>
            <p>{error instanceof Error ? error.message : t('pages.errors.unknownError', { defaultValue: 'Unknown error occurred' })}</p>
          </AlertDescription>
        </Alert>
      </RecordPage>
    );
  }
};

export default ContactDetailPage;

export const dynamic = "force-dynamic";
