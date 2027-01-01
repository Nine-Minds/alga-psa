import { expect, it } from 'vitest';
import { CONNECTWISE_REQUIRED_FILES, validateConnectWiseFiles } from './connectWiseUpload';
import { HALOPSA_FILES, HALOPSA_REQUIRED_FILES } from '@alga-psa/migration-connectors';
import { HALOPSA_REQUIRED_UPLOAD_FILES, HALOPSA_UPLOAD_FILES, validateHaloPsaFiles } from './haloPsaUpload';
import { MSP_MANAGER_REQUIRED_FEEDS, validateMspManagerFiles } from './mspManagerUpload';

it.each([
  { source: 'ConnectWise', validate: validateConnectWiseFiles, required: [...CONNECTWISE_REQUIRED_FILES],
    extras: ['products.csv', 'agreements.csv', 'time_entries.csv', 'attachments.csv'], missing: 'AMP_CW_FEED_MISSING' },
  { source: 'MSP Manager', validate: validateMspManagerFiles, required: MSP_MANAGER_REQUIRED_FEEDS.map(name => name + '.json'),
    extras: ['ServiceItems.csv', 'ServiceItemRates.xlsx', 'TicketTimeEntriesView.json', 'TicketsAttachments.json'], missing: 'AMP_MSP_FEED_MISSING' },
  { source: 'HaloPSA', validate: validateHaloPsaFiles, required: [...HALOPSA_REQUIRED_UPLOAD_FILES],
    extras: ['Attachments.csv', 'Items.csv', 'ItemSuppliers.csv', 'Contracts.csv'], missing: 'AMP_HALO_FEED_MISSING' },
])('accepts optional $source exports without relaxing required files', ({ validate, required, extras, missing }) => {
  const files = (names: string[]) => names.map(name => ({ name, size: 100 }));
  const core = files(required.filter(name => !/configurations|assets|ticket|actions/i.test(name)));
  const excludeRecordTypes = ['assets', 'tickets', 'ticket_comments', 'attachments', 'time_entries'];
  expect(validate(core, { excludeRecordTypes })).toEqual(core);
  expect(() => validate(core, { excludeRecordTypes: ['assets'] })).toThrow(missing);
  expect(validate(files(required))).toEqual(files(required));
  expect(validate(files([...required, ...extras]))).toEqual(files([...required, ...extras]));
  expect(() => validate(files([...required.slice(0, -1), ...extras]))).toThrow(missing);
  expect(() => validate(files([...required, ...extras, extras[0].toUpperCase()]))).toThrow(/DUPLICATE/);
});

it('accepts exactly the files the HaloPSA connector reads, under their own names', () => {
  expect([...HALOPSA_UPLOAD_FILES].sort()).toEqual(HALOPSA_FILES.map(file => file.fileName).sort());
  expect([...HALOPSA_REQUIRED_UPLOAD_FILES].sort()).toEqual([...HALOPSA_REQUIRED_FILES].sort());
  const lower = HALOPSA_REQUIRED_UPLOAD_FILES.map(name => ({ name: name.toLowerCase(), size: 1 }));
  expect(validateHaloPsaFiles(lower).map(file => file.name)).toEqual([...HALOPSA_REQUIRED_UPLOAD_FILES]);
  expect(() => validateHaloPsaFiles([...lower, { name: '../Clients.csv', size: 1 }])).toThrow('AMP_HALO_FEED_UNKNOWN');
  expect(() => validateHaloPsaFiles([{ name: 'Clients.csv', size: 0 }])).toThrow('AMP_HALO_FILES_INVALID');
  expect(() => validateHaloPsaFiles(lower, { maxTotalBytes: 2 })).toThrow('AMP_LIMIT_EXCEEDED');
});
