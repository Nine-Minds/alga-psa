import type { RecordsImportDefinition } from '@alga-psa/shared/lib/recordsImport/definition';
import { createContactRowImporter } from './contactRowImporter';
import { CONTACT_IMPORT_FIELDS } from './fields';
import { describeVisibleRecords } from './visibleRecords';

export const contactRecordsImport: RecordsImportDefinition = {
  recordType: 'contacts',
  resource: 'contact',
  targetEntityType: 'contacts',
  fields: CONTACT_IMPORT_FIELDS,
  createImporter: async () => createContactRowImporter(),
  describeRecords: (...args) => describeVisibleRecords({
    resource: 'contact', table: 'contacts', id: 'contact_name_id', name: 'full_name', detail: 'email',
  }, ...args),
};
