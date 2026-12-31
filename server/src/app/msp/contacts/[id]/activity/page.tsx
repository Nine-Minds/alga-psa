import { cache } from 'react';
import { getContactByContactNameId, getInteractionsForEntity } from '@alga-psa/clients/actions';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { RecordHeading, RecordPage } from '@alga-psa/ui/components/RecordPage';
import type { Metadata } from 'next';
import ContactActivityFeed from './ContactActivityFeed';
import BackNav from '@alga-psa/ui/components/BackNav';

const getCachedContact = cache((id: string) => getContactByContactNameId(id));

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  try {
    const { id } = await params;
    const contact = await getCachedContact(id);
    if (contact) {
      return {
        title: t('msp.contacts.detail.activity.title', {
          contactName: contact.full_name,
          defaultValue: '{{contactName}} - Activity',
        }),
      };
    }
  } catch (error) {
    console.error('[generateMetadata] Failed to fetch contact title:', error);
  }
  return {
    title: t('msp.contacts.detail.activity.fallbackTitle', { defaultValue: 'Contact activity' }),
  };
}

export default async function ContactActivityPage({ params }: { params: Promise<{ id: string }> }) {
  const resolvedParams = await params;
  const contact = await getCachedContact(resolvedParams.id);
  const interactions = await getInteractionsForEntity(resolvedParams.id, 'contact');

  const { t } = await getServerTranslation(undefined, 'common');

  if (!contact) {
    return <div>{t('pages.errors.contactNotFound')}</div>;
  }

  return (
      <RecordPage>
        <RecordHeading
          back={<BackNav href={`/msp/contacts/${contact.contact_name_id}`} backTo="previous" />}
          title={t('pages.titles.activityFeedFor', { defaultValue: 'Activity feed for {{name}}', name: contact.full_name })}
          crumb={contact.full_name}
        />
        <ContactActivityFeed
          entityId={contact.contact_name_id}
          initialInteractions={interactions}
        />
      </RecordPage>
  );
}
