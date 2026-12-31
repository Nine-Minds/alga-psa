import { TenantEntity } from ".";

/** Who may read a document or folder; see shared/lib/contentAudience.ts (same three values). */
export type DocumentContentAudience = 'requester' | 'shared_it' | 'organization_private';

/** Type-only brand: only `audienceColumns()` (below) produces this. */
export declare const audienceColumnsBrand: unique symbol;

/**
 * The stored `{ audience, is_client_visible }` pair. It is minted by one helper from one audience, so the
 * two columns cannot disagree. Writers spread it into their insert or update; a row shape that omits the
 * two columns (`DocumentInsert`, `DocumentFolderInsert`, ...) makes writing either one by hand a compile error.
 */
export interface AudienceColumns {
    readonly audience: DocumentContentAudience;
    readonly is_client_visible: boolean;
    readonly [audienceColumnsBrand]: true;
}

/**
 * The one place the two stored columns are paired: `is_client_visible === (audience === 'requester')`.
 * Every document and folder writer (inserts and updates alike) spreads this instead of writing either
 * column; `DocumentInsert`, `DocumentUpdate` and `DocumentFolderInsert` omit both columns from the row
 * shape, so a hand-written `is_client_visible` does not compile. When `is_client_visible` becomes derived
 * in the database (S5), deleting the second line is the whole change.
 *
 * Lives in `@alga-psa/types` (with the brand) so that low-level packages such as storage can mint the pair
 * without depending on `@alga-psa/shared`; `shared/lib/documentCreationAudience` re-exports it.
 */
export function audienceColumns(audience: DocumentContentAudience): AudienceColumns {
    return { audience, is_client_visible: audience === 'requester' } as AudienceColumns;
}

/**
 * Audience columns for a writer with no human author (email, telephony, meeting artifacts, invoices, asset
 * custody, KB sync) that today decides only "client-visible or not". `true` is `requester`, `false` is
 * `organization_private`; such a writer never produces `shared_it`.
 */
export function visibilityAudienceColumns(clientVisible: boolean): AudienceColumns {
    return audienceColumns(clientVisible ? 'requester' : 'organization_private');
}

export interface IDocument extends TenantEntity {
    document_id: string;
    document_name: string;
    type_id: string | null;
    shared_type_id?: string;
    user_id: string;
    contact_name_id?: string;
    client_id?: string;
    ticket_id?: string;
    schedule_id?: string;
    asset_id?: string;
    order_number: number;
    created_by: string;
    edited_by?: string;
    entered_at?: Date;
    updated_at?: Date;

    // Storage-related fields
    file_id?: string;
    storage_path?: string;
    mime_type?: string;
    file_size?: number;

    // Folder organization
    folder_path?: string;
    /** Derived from `audience` (`=== 'requester'`); read-only so no writer sets it by hand. */
    readonly is_client_visible?: boolean;
    /** Stored content audience: `organization_private`, `shared_it` or `requester`. */
    readonly audience?: DocumentContentAudience;
    /** Read-time comment lifecycle gate; does not replace the document visibility setting. */
    comment_attachment_is_public?: boolean;

    // Render provenance (generated documents only)
    source_template_id?: string | null;
    source_template_version?: number | null;
    rendered_locale?: string | null;

    // Preview/thumbnail system
    thumbnail_file_id?: string;
    preview_file_id?: string;
    preview_generated_at?: Date;

    // Additional fields (not in the database)
    created_by_full_name?: string;
    type_name?: string;
    type_icon?: string;
}

export interface IDocumentType extends TenantEntity {
    type_id: string;
    type_name: string;
    icon?: string;
    isShared: boolean;
}

export interface ISharedDocumentType {
    type_id: string;
    type_name: string;
    icon?: string;
    description?: string;
    created_at?: Date;
    updated_at?: Date;
    isShared: boolean;
}

// Document storage configuration
export interface IDocumentStorageConfig {
    allowed_mime_types: string[];
    max_file_size: number;
}

// Document upload response
export interface IDocumentUploadResponse {
    file_id: string;
    storage_path: string;
    mime_type: string;
    file_size: number;
    original_name: string;
}

// Document filters for searching/filtering documents
export interface DocumentFilters {
    type?: string;
    entityType?: string;
    entityId?: string;
    entityLabel?: string;
    uploadedBy?: string;
    searchTerm?: string;
    excludeEntityId?: string;
    excludeEntityType?: string;
    updated_at_start?: string;
    updated_at_end?: string;
    folder_path?: string;
    sortBy?: 'document_name' | 'updated_at' | 'file_size' | 'created_by_full_name';
    sortOrder?: 'asc' | 'desc';
    showAllDocuments?: boolean;
    clientVisibility?: 'all' | 'visible' | 'hidden';
}

// Document preview response
export interface PreviewResponse {
    success: boolean;
    content?: string;
    previewImage?: string;
    error?: string;
    pageCount?: number;
}

// Document content stored in separate table
export interface IDocumentContent extends TenantEntity {
    id: string;
    document_id: string;
    content: string;
    created_by_id: string;
    updated_by_id: string;
    created_at: Date;
    updated_at: Date;
}

/** The two audience columns are written only through `AudienceColumns`. */
export type WithoutAudienceColumns<T> = Omit<T, 'audience' | 'is_client_visible'>;
export type DocumentInput = WithoutAudienceColumns<Omit<IDocument, 'document_id'>>;
/** A document row as written: every other column, plus the audience pair from `audienceColumns()`. */
export type DocumentInsert = WithoutAudienceColumns<IDocument> & AudienceColumns;
/**
 * An update writes either no audience column or the complete branded pair (`...audienceColumns(a)`). A bare
 * `Partial<AudienceColumns>` would let `{ is_client_visible: true }` through (Partial drops the brand), so the
 * alternatives are spelled out and the half-pair is a compile error.
 */
export type NoAudienceColumns = { audience?: never; is_client_visible?: never };
export type AudienceColumnsOrNone = AudienceColumns | NoAudienceColumns;
export type DocumentUpdate = Partial<WithoutAudienceColumns<IDocument>> & AudienceColumnsOrNone;
export type DocumentContentInput = Omit<IDocumentContent, 'id'>;

// Input type for updating document content
export interface UpdateDocumentContentInput {
    content: string;
    updated_by_id: string;
}
export interface PaginatedDocumentsResponse {
  documents: IDocument[];
  totalCount: number;
  currentPage: number;
  totalPages: number;
}

// Folder-related interfaces
export interface IDocumentFolder extends TenantEntity {
  folder_id: string;
  folder_path: string;
  folder_name: string;
  parent_folder_id: string | null;
  created_at?: Date;
  created_by?: string | null;
  entity_id?: string | null;
  entity_type?: string | null;
  /** Derived from `audience` (`=== 'requester'`); read-only so no writer sets it by hand. */
  readonly is_client_visible?: boolean;
  readonly audience?: DocumentContentAudience;
}

export type DocumentFolderInsert = WithoutAudienceColumns<IDocumentFolder> & AudienceColumns;

export interface IFolderNode {
  path: string;
  name: string;
  children: IFolderNode[];
  documentCount: number;
  entity_id?: string | null;
  entity_type?: string | null;
  is_client_visible?: boolean;
}

export interface IFolderStats {
  path: string;
  documentCount: number;
  totalSize: number;
}
