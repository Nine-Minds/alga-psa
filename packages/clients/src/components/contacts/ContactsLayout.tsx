import { IContact } from '@alga-psa/types';
import ContactsTabsShell from './ContactsTabsShell';

interface ContactsLayoutProps {
  uniqueContacts: IContact[];
}

export default function ContactsLayout({ uniqueContacts }: ContactsLayoutProps) {
  return <ContactsTabsShell initialTab="individuals" initialContacts={uniqueContacts} />;
}
