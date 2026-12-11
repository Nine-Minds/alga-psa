import type { Knex } from 'knex';
import { getPriceBook } from '@alga-psa/billing/lib/catalog/priceBooks';
import { parseConfiguration } from './MigrationPlanner';
import type { MigrationJobConfiguration } from './types';

export interface PriceBookJobRow {
  migration_job_id: string;
  price_book_id: string | null;
  price_book_currency_code: string | null;
  configuration: unknown;
}

/** The immutable migration_jobs columns are authoritative for pricebook identity. */
export async function configurationForPriceBookJob(
  trx: Knex | Knex.Transaction,
  tenant: string,
  job: PriceBookJobRow,
): Promise<MigrationJobConfiguration> {
  const configuration = parseConfiguration(job.configuration);
  if (!job.price_book_id) {
    if (configuration.priceBook) throw new Error('Price book job configuration has no authoritative price_book_id.');
    return configuration;
  }
  const book = await getPriceBook(trx, tenant, job.price_book_id);
  if (!book) throw new Error('The authoritative price book for this import no longer exists.');
  if (configuration.priceBook && (
    configuration.priceBook.priceBookId !== job.price_book_id
    || String(configuration.priceBook.effectiveDate).slice(0, 10) !== book.effective_date
    || (configuration.priceBook.currency ?? null) !== (job.price_book_currency_code ?? null)
  )) {
    throw new Error('Price book configuration does not match the immutable import identity.');
  }
  return {
    ...configuration,
    priceBook: {
      priceBookId: job.price_book_id,
      effectiveDate: book.effective_date,
      currency: job.price_book_currency_code,
    },
  };
}
