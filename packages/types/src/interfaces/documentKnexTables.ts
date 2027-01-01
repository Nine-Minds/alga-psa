import type { Knex } from 'knex';
import type {
  IDocument,
  DocumentInsert,
  DocumentUpdate,
  IDocumentFolder,
  DocumentFolderInsert,
  DocumentFolderUpdate,
} from './document.interface';

/**
 * Knex table typing for the two audience-bearing tables. Every `knex('documents')`, `trx('document_folders')`
 * and `tenantDb(...).table('documents')` call in a program that includes `@alga-psa/types` is checked against
 * these shapes: the row read back is `IDocument` / `IDocumentFolder`, but an insert or update must carry the
 * complete `audienceColumns()` pair (or, for updates, neither column). See `AudienceColumns`.
 */
declare module 'knex/types/tables' {
  interface Tables {
    documents: Knex.CompositeTableType<IDocument, DocumentInsert, DocumentUpdate>;
    document_folders: Knex.CompositeTableType<IDocumentFolder, DocumentFolderInsert, DocumentFolderUpdate>;
  }
}

export {};
