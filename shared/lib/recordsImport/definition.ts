import type { Knex } from 'knex';
import type { IUserWithRoles } from '@alga-psa/types';
import type { RecordsImportFields } from './file';
import type { RecordsImportExisting, RecordsImportMessage, RecordsImportRowResult } from './types';

/** What the engine passes to a row importer: the row's own transaction and the user it acts for. */
export interface RecordsImportRowContext {
  trx: Knex.Transaction;
  tenant: string;
  user: IUserWithRoles;
  existing: RecordsImportExisting;
}

export interface RecordsImportRowImporter {
  /**
   * Finds the row's existing record, checks the user's access to everything the row touches, and writes it. Runs
   * in the row's own transaction, which also saves the outcome: throwing undoes everything the row wrote.
   */
  importRow(context: RecordsImportRowContext, values: Record<string, unknown>): Promise<RecordsImportRowResult>;
  /** The message to store for an error `importRow` threw; null for one that is not about the row's content. */
  describeError(error: unknown): RecordsImportMessage | null;
}

/** Everything the engine needs to know about one kind of record. */
export interface RecordsImportDefinition {
  recordType: string;
  /** Permission resource. Importing takes `importAction` on it, and `update` too when existing records are updated. */
  resource: string;
  /** `create` unless set. For records without a permission of their own, such as project tasks, which take `project:update`. */
  importAction?: 'create' | 'update';
  /** Table the records live in, stored with each outcome. */
  targetEntityType: string;
  fields: RecordsImportFields;
  /** Checks the choices that apply to the whole file, when the import is created. Throws for bad ones. */
  parseOptions?(raw: unknown): Record<string, unknown>;
  /** Called once per run, to read the tenant settings every row needs. */
  createImporter(knex: Knex, tenant: string, options: Record<string, unknown>): Promise<RecordsImportRowImporter>;
  /** What the results list may show of these records. Leave out any the user can no longer see. */
  describeRecords(
    knex: Knex, tenant: string, user: IUserWithRoles, ids: string[],
  ): Promise<Map<string, { name: string | null; detail: string | null }>>;
}
