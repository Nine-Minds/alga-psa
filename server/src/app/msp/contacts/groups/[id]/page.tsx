import { cache } from 'react';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import type { IDocument } from '@alga-psa/types';
import { ContactGroupDetail } from '@alga-psa/clients';
import { getCurrentUser, hasPermission } from '@alga-psa/auth';
import { getDocumentsByEntity } from '@alga-psa/documents/actions/documentActions';
import {
  getContactGroupById,
  getContactGroupRelatedWork,
  getContactGroupTicketsSummary,
  type ContactGroupTicketsSummary,
  type ContactRelatedWorkSummary,
} from '@alga-psa/clients/actions';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { AIChatContextBoundary } from '@product/chat/context';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getCurrentTenantProduct } from '@/lib/productAccess';

const getCachedGroup = cache((id: string) => getContactGroupById(id));

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  try {
    const { id } = await params;
    const group = await getCachedGroup(id);
    if (group && !isActionMessageError(group) && !isActionPermissionError(group)) {
      return { title: group.name };
    }
  } catch (error) {
    console.error('[generateMetadata] Failed to fetch contact group title:', error);
  }
  const { t } = await getServerTranslation(undefined, 'metadata');
  return { title: t('msp.contacts.groups.detail.fallbackTitle', { defaultValue: 'Contact Group' }) };
}

interface ContactGroupDetailPageProps {
  params: Promise<{ id: string }>;
}

async function settledValue<T>(promise: Promise<T>, fallback: T): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    console.error('[group-detail] Optional data fetch failed:', error);
    return fallback;
  }
}

const ContactGroupDetailPage = async ({ params }: ContactGroupDetailPageProps) => {
  const { id } = await params;
  const isAlgaDesk = (await getCurrentTenantProduct()) === 'algadesk';

  const currentUser = await getCurrentUser();
  if (!currentUser) return notFound();

  const group = await getCachedGroup(id);
  if (!group || isActionMessageError(group) || isActionPermissionError(group)) {
    return notFound();
  }

  // Manage = the same contact:update grant the group actions require; the page
  // only hides affordances with it — the actions re-check authorization anyway.
  const canManage = await hasPermission(currentUser, 'contact', 'update');

  const [documentsResponse, ticketsSummary, relatedWork] = await Promise.all([
    isAlgaDesk
      ? Promise.resolve([] as IDocument[])
      : settledValue(getDocumentsByEntity(id, 'contact_group').then((response) => {
          if (isActionMessageError(response) || isActionPermissionError(response)) {
            throw new Error(getErrorMessage(response));
          }
          return response.documents;
        }), [] as IDocument[]),
    settledValue(getContactGroupTicketsSummary(id), null as ContactGroupTicketsSummary | null),
    isAlgaDesk
      ? Promise.resolve(null)
      : settledValue(getContactGroupRelatedWork(id), null as ContactRelatedWorkSummary | null),
  ]);

  const safeTickets = isActionMessageError(ticketsSummary) || isActionPermissionError(ticketsSummary)
    ? null
    : ticketsSummary;
  const safeRelatedWork = isActionPermissionError(relatedWork) ? null : relatedWork;

  return (
    <AIChatContextBoundary
      value={{
        pathname: `/msp/contacts/groups/${id}`,
        screen: {
          key: 'contacts.groups.detail',
          label: 'Contact Group',
        },
      }}
    >
      <div className="p-6">
        <ContactGroupDetail
          group={group}
          documents={documentsResponse}
          showDocuments={!isAlgaDesk}
          ticketsSummary={safeTickets}
          showRelatedWork={!isAlgaDesk}
          relatedWork={safeRelatedWork}
          canManage={canManage}
        />
      </div>
    </AIChatContextBoundary>
  );
};

export default ContactGroupDetailPage;

export const dynamic = 'force-dynamic';
