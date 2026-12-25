import { z } from 'zod';
import type { RecordsImportFields } from '@alga-psa/shared/lib/recordsImport/file';

/**
 * The columns of an opening balances import file, and the choices that apply to all of it. Free of server imports: the
 * dialog writes this file. It carries names as typed; products and locations are matched when each row is written.
 */
export const OPENING_BALANCE_RECORDS_IMPORT_FIELDS = {
  /** Shown in the results for a row that was not saved. The importer does not read it. */
  item: 'text',
  sku: 'text',
  product: 'text',
  location: 'text',
  quantity: 'text',
  serial_number: 'text',
  mac_address: 'text',
  unit_cost: 'text',
} as const satisfies RecordsImportFields;

export const DEFAULT_OPENING_BALANCE_BATCH_LABEL = 'opening-balance';
export const MAX_OPENING_BALANCE_BATCH_LABEL_LENGTH = 200;

const optionsSchema = z.object({
  /** Names the batch. A product at a location gets one opening balance per label. */
  batchLabel: z.string().trim().max(MAX_OPENING_BALANCE_BATCH_LABEL_LENGTH).default('')
    .transform((label) => label || DEFAULT_OPENING_BALANCE_BATCH_LABEL),
  /** Turns on stock tracking for products that have no inventory settings yet. */
  createMissingSettings: z.boolean().default(true),
});

export type OpeningBalanceImportOptions = z.output<typeof optionsSchema>;

export const parseOpeningBalanceImportOptions = (raw: unknown): OpeningBalanceImportOptions => optionsSchema.parse(raw ?? {});

/** Marks the movements of a batch, and recognises them later. Imports made before the background import wrote the same text. */
export const openingBalanceReason = (batchLabel: string): string => `opening_balance_import: ${batchLabel}`;
