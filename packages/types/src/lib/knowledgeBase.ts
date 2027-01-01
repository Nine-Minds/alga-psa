import type { IDocument } from '../interfaces/document.interface';

export type ArticleType = 'how_to' | 'faq' | 'troubleshooting' | 'reference';
export type ArticleAudience = 'internal' | 'client' | 'public';
export type ArticleStatus = 'draft' | 'review' | 'published' | 'archived';
export type ReviewStatus = 'pending' | 'approved' | 'rejected' | 'changes_requested';

export const ARTICLE_TYPE_VALUES: ReadonlyArray<ArticleType> = [
  'how_to',
  'faq',
  'troubleshooting',
  'reference',
] as const;

export const ARTICLE_AUDIENCE_VALUES: ReadonlyArray<ArticleAudience> = [
  'internal',
  'client',
  'public',
] as const;

export const ARTICLE_STATUS_VALUES: ReadonlyArray<ArticleStatus> = [
  'draft',
  'review',
  'published',
  'archived',
] as const;

export const ARTICLE_TYPE_LABEL_DEFAULTS: Record<ArticleType, string> = {
  how_to: 'How-to',
  faq: 'FAQ',
  troubleshooting: 'Troubleshooting',
  reference: 'Reference',
};

export const ARTICLE_AUDIENCE_LABEL_DEFAULTS: Record<ArticleAudience, string> = {
  internal: 'Internal',
  client: 'Client',
  public: 'Public',
};

export const ARTICLE_STATUS_LABEL_DEFAULTS: Record<ArticleStatus, string> = {
  draft: 'Draft',
  review: 'In review',
  published: 'Published',
  archived: 'Archived',
};

export interface IKBArticle {
  article_id: string;
  tenant: string;
  document_id: string;
  slug: string;
  article_type: ArticleType;
  audience: ArticleAudience;
  status: ArticleStatus;
  next_review_due: Date | null;
  review_cycle_days: number | null;
  last_reviewed_at: Date | null;
  last_reviewed_by: string | null;
  view_count: number;
  helpful_count: number;
  not_helpful_count: number;
  category_id: string | null;
  /**
   * `all` (the default: every client sees it, subject to status and audience)
   * or `restricted`, in which case `kb_article_clients` names the clients that
   * may. A restricted article with no clients is visible to none of them.
   */
  client_scope: KbArticleClientScopeValue;
  created_at: Date;
  updated_at: Date;
  created_by: string | null;
  updated_by: string | null;
  published_at: Date | null;
  published_by: string | null;
}

export type KbArticleClientScopeValue = 'all' | 'restricted';

/** What the current user may do with one article. The server decides; screens only follow. */
export interface IKBArticlePermissions {
  /** Change the text and the details. */
  canEdit: boolean;
  /** Submit for review, publish and archive. */
  canChangeStatus: boolean;
  canDelete: boolean;
}

/** What the current user may do in the knowledge base as a whole. */
export interface IKnowledgeBasePermissions {
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
}

export interface IKBArticleWithDocument extends IKBArticle {
  document?: IDocument;
  document_name?: string;
  block_data?: unknown;
  /** Present on single-article reads by internal users. */
  permissions?: IKBArticlePermissions;
  /** The clients a `restricted` article is visible to; present on single-article reads. */
  client_ids?: string[];
  /** Those clients, named; present with `client_ids`. */
  clients?: Array<{ client_id: string; client_name: string }>;
}

export interface IKBArticleReviewer {
  reviewer_id: string;
  tenant: string;
  article_id: string;
  user_id: string;
  review_status: ReviewStatus;
  review_notes: string | null;
  assigned_at: Date;
  reviewed_at: Date | null;
  assigned_by: string | null;
}

export interface IKBArticleTemplate {
  template_id: string;
  tenant: string;
  name: string;
  description: string | null;
  article_type: ArticleType;
  content_template: any;
  is_default: boolean;
  created_at: Date;
  updated_at: Date;
}
