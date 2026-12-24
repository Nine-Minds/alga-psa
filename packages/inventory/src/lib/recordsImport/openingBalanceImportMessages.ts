import type { RecordsImportMessage } from '@alga-psa/shared/lib/recordsImport/types';

/** A message about a row or the file. Free of server imports: the preview shows the same ones as the results. */
export const stockMessage = (key: string, text: string, params?: RecordsImportMessage['params']): RecordsImportMessage => ({
  text,
  key: `features/inventory:import_.rows.${key}`,
  ...(params ? { params } : {}),
});

/** One answer for a location that does not exist, is inactive or hidden, or is a van of somebody else. */
export const LOCATION_NOT_FOUND = stockMessage('locationNotFound', 'Stock location not found, or you cannot add stock to it');
export const PRODUCT_NOT_FOUND = stockMessage('productNotFound', 'Product not found');
export const SERIAL_EXISTS = stockMessage('serialExists', 'A unit with this serial number already exists');
export const MAC_EXISTS = stockMessage('macExists', 'A unit with this MAC address already exists');

/** Why a quantity is skipped. When the row says another quantity than the batch added, the user has to know: it is not made up for. */
export const alreadyImported = (imported: number, quantity: number): RecordsImportMessage => (imported === quantity
  ? stockMessage('alreadyImported', 'This product already has an opening balance at this location under this batch label')
  : stockMessage(
    'alreadyImportedOther',
    `This batch label already added ${imported} at this location, and the row says ${quantity}. The stock stays as it is. Import a missing quantity under a different batch label`,
    { imported, quantity },
  ));
