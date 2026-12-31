import type { RecordsImportDefinition } from '@alga-psa/shared/lib/recordsImport/definition';
import { createClientRowImporter } from './clientRowImporter';
import { CLIENT_IMPORT_FIELDS } from './fields';
import { describeVisibleRecords } from './visibleRecords';

export const clientRecordsImport: RecordsImportDefinition = {
  recordType: 'clients',
  resource: 'client',
  targetEntityType: 'clients',
  fields: CLIENT_IMPORT_FIELDS,
  createImporter: createClientRowImporter,
  describeRecords: (...args) => describeVisibleRecords({
    resource: 'client', table: 'clients', id: 'client_id', name: 'client_name',
  }, ...args),
};
