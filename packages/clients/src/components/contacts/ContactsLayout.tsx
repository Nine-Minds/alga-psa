import { IContact } from '@alga-psa/types';
import ContactsTabsShell from './ContactsTabsShell';
import { type ContactsPageData } from './Contacts';

interface ContactsLayoutProps {
  uniqueContacts: IContact[];
  initialPage?: ContactsPageData;
}

export default function ContactsLayout({ uniqueContacts, initialPage }: ContactsLayoutProps) {
  return <ContactsTabsShell initialTab="individuals" initialContacts={uniqueContacts} initialPage={initialPage} />;
}
