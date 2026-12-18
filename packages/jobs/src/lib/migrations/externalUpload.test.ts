import { expect, it } from 'vitest';
import { CONNECTWISE_REQUIRED_FILES, validateConnectWiseFiles } from './connectWiseUpload';
import { MSP_MANAGER_REQUIRED_FEEDS, validateMspManagerFiles } from './mspManagerUpload';

it.each([
  { source: 'ConnectWise', validate: validateConnectWiseFiles, required: [...CONNECTWISE_REQUIRED_FILES],
    extras: ['products.csv', 'agreements.csv', 'time_entries.csv', 'attachments.csv'], missing: 'AMP_CW_FEED_MISSING' },
  { source: 'MSP Manager', validate: validateMspManagerFiles, required: MSP_MANAGER_REQUIRED_FEEDS.map(name => name + '.json'),
    extras: ['ServiceItems.csv', 'ServiceItemRates.xlsx', 'TicketTimeEntriesView.json', 'TicketsAttachments.json'], missing: 'AMP_MSP_FEED_MISSING' },
])('accepts optional $source exports without relaxing required files', ({ validate, required, extras, missing }) => {
  const files = (names: string[]) => names.map(name => ({ name, size: 100 }));
  const core = files(required.filter(name => !/configurations|assetsview|ticket/i.test(name)));
  expect(validate(core, { excludeRecordTypes: ['assets', 'tickets', 'ticket_comments', 'attachments', 'time_entries'] })).toEqual(core);
  expect(() => validate(core, { excludeRecordTypes: ['assets'] })).toThrow(missing);
  expect(validate(files(required))).toEqual(files(required));
  expect(validate(files([...required, ...extras]))).toEqual(files([...required, ...extras]));
  expect(() => validate(files([...required.slice(0, -1), ...extras]))).toThrow(missing);
  expect(() => validate(files([...required, ...extras, extras[0].toUpperCase()]))).toThrow(/DUPLICATE/);
});
