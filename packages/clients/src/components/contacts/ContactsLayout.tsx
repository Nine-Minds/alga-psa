import { IContact } from '@alga-psa/types';
import Contacts, { type ContactsPageData } from './Contacts';

interface ContactsLayoutProps {
  uniqueContacts: IContact[];
  initialPage?: ContactsPageData;
}

export default function ContactsLayout({ uniqueContacts, initialPage }: ContactsLayoutProps) {
  return <Contacts initialContacts={uniqueContacts} initialPage={initialPage} />;
}
