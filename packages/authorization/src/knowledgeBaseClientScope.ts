import type { Knex } from 'knex';
import { tenantDb } from '@alga-psa/db';

/**
 * The optional client restriction of a knowledge base article — ONE predicate,
 * two facets, used by every read path.
 *
 * An article is `client_scope = 'all'` (the default, and what every article was
 * before this existed) or `'restricted'`, in which case `kb_article_clients`
 * names the clients that may see it. A restricted article with NO rows is
 * visible to no client at all: the emptiness is never read as "all", because
 * deleting or merging a client would otherwise publish an article to everyone,
 * which is the opposite of what a restriction is for. That is also why the
 * scope is its own column instead of being inferred from the join table.
 *
 * Internal staff are never narrowed by this. It bounds client-portal readers
 * and the co-managed seat technician, whose client always comes from the
 * server (the portal session's client, the seat's arrangement) and never from
 * the browser.
 *
 * Both facets live here so a list query and a single-record check cannot
 * disagree: `applyKbArticleClientScopeSql` for the SQL, and
 * `kbArticleVisibleToClients` for a record already in hand.
 */

export const KB_ARTICLE_CLIENTS_TABLE = 'kb_article_clients';

export const KB_ARTICLE_CLIENT_SCOPES = ['all', 'restricted'] as const;

export type KbArticleClientScope = (typeof KB_ARTICLE_CLIENT_SCOPES)[number];

export function isKbArticleClientScope(value: unknown): value is KbArticleClientScope {
  return typeof value === 'string' && (KB_ARTICLE_CLIENT_SCOPES as readonly string[]).includes(value);
}

/** Only an explicit `'restricted'` restricts. Anything else is the open default. */
export function isRestrictedKbArticleScope(clientScope: unknown): boolean {
  return clientScope === 'restricted';
}

export const KB_ARTICLE_PUBLIC_CANNOT_BE_RESTRICTED =
  'A public article cannot be limited to particular clients. Change the audience to Clients, or remove the restriction.';

/**
 * Why this scope/audience pair is refused, or null when it is legal. `public`
 * means the whole internet, which a per-client list cannot narrow, so the two
 * must never be stored together. Called by the actions and by the REST service,
 * so one rule answers both.
 */
export function kbArticleClientScopeViolation(
  audience: string | null | undefined,
  clientScope: unknown
): string | null {
  if (clientScope !== undefined && clientScope !== null && !isKbArticleClientScope(clientScope)) {
    return `Unknown article client scope '${String(clientScope)}'.`;
  }
  if (isRestrictedKbArticleScope(clientScope) && audience === 'public') {
    return KB_ARTICLE_PUBLIC_CANNOT_BE_RESTRICTED;
  }
  return null;
}

export interface KbArticleClientScopeSqlOptions {
  /** Alias of `kb_articles` in the query being narrowed. */
  articleAlias: string;
  /** The clients this reader stands for. Empty ⇒ no restricted article is readable. */
  clientIds: readonly string[];
  /**
   * The tenant being read. When given, the EXISTS subquery pins its own
   * relation to it as a constant besides correlating on the article's tenant,
   * so Citus can plan the statement on one shard (the same reason
   * `createDocumentRelationshipSqlAdapter` takes it).
   */
  tenant?: string | null;
}

/** AND "this reader's clients may see the article" onto a query over `kb_articles`. */
export function applyKbArticleClientScopeSql(
  builder: Knex.QueryBuilder,
  options: KbArticleClientScopeSqlOptions
): void {
  const { articleAlias } = options;
  const clientIds = [...new Set(options.clientIds.filter((id) => typeof id === 'string' && id.length > 0))];

  builder.where(function kbArticleClientScope(this: Knex.QueryBuilder) {
    // `is distinct from` so a row whose scope is somehow absent keeps the
    // pre-restriction behaviour instead of vanishing from every list.
    this.whereRaw(`?? is distinct from ?`, [`${articleAlias}.client_scope`, 'restricted']);
    this.orWhere(function restrictedToThisReader(this: Knex.QueryBuilder) {
      if (clientIds.length === 0) {
        this.whereRaw('1 = 0');
        return;
      }
      this.whereExists(function articleClient(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from(`${KB_ARTICLE_CLIENTS_TABLE} as scope_kac`)
          .whereRaw('?? = ??', ['scope_kac.tenant', `${articleAlias}.tenant`])
          .whereRaw('?? = ??', ['scope_kac.article_id', `${articleAlias}.article_id`])
          .whereIn('scope_kac.client_id', clientIds);
        if (options.tenant) this.where('scope_kac.tenant', options.tenant);
      });
    });
  });
}

export interface KbArticleClientScopeRecord {
  client_scope?: string | null;
  /** The clients a restricted article names. Required to allow a restricted article. */
  restrictedClientIds?: readonly string[] | null;
}

/**
 * Whether a reader standing for `clientIds` may see this article. A restricted
 * article whose client list could not be loaded is refused: an unknown
 * restriction is a closed one.
 */
export function kbArticleVisibleToClients(
  article: KbArticleClientScopeRecord,
  clientIds: readonly string[]
): boolean {
  if (!isRestrictedKbArticleScope(article.client_scope)) return true;
  const allowed = article.restrictedClientIds;
  if (!Array.isArray(allowed) || allowed.length === 0) return false;
  return clientIds.some((clientId) => Boolean(clientId) && allowed.includes(clientId));
}

/**
 * The clients each of `articleIds` is restricted to. Every id asked for is
 * present; an unrestricted article (or one with no rows) maps to an empty array.
 */
export async function loadKbArticleClientIds(
  conn: Knex | Knex.Transaction,
  tenant: string,
  articleIds: readonly string[]
): Promise<Map<string, string[]>> {
  const wanted = [...new Set(articleIds.filter(Boolean))];
  const byArticle = new Map<string, string[]>(wanted.map((id) => [id, []]));
  if (wanted.length === 0) return byArticle;

  const rows = await tenantDb(conn, tenant).table(KB_ARTICLE_CLIENTS_TABLE)
    .whereIn('article_id', wanted)
    .select<Array<{ article_id: string; client_id: string }>>('article_id', 'client_id');
  for (const row of rows) {
    byArticle.get(String(row.article_id))?.push(String(row.client_id));
  }
  return byArticle;
}

/**
 * Documents a reader standing for `clientIds` must NOT reach, because the KB
 * article they hold (or whose child they are) is restricted to other clients.
 *
 * Both halves matter. A KB article's own document carries the body, so a direct
 * document or file URL has to be refused; and a `document_associations` row
 * naming a client — which the Hudu import creates — must not let that client's
 * portal read an article restricted to someone else. The children (embedded
 * images) are covered by their parent association in the caller.
 */
export async function kbRestrictedArticleDocuments(
  conn: Knex | Knex.Transaction,
  tenant: string,
  documentIds: readonly string[],
  clientIds: readonly string[]
): Promise<Set<string>> {
  const denied = new Set<string>();
  const wanted = [...new Set(documentIds.filter(Boolean))];
  if (wanted.length === 0) return denied;

  const scoped = tenantDb(conn, tenant);
  const restricted = await scoped.table('kb_articles')
    .where('client_scope', 'restricted')
    .whereIn('document_id', wanted)
    .select<Array<{ article_id: string; document_id: string }>>('article_id', 'document_id');
  if (restricted.length === 0) return denied;

  const allowedByArticle = await loadKbArticleClientIds(
    conn,
    tenant,
    restricted.map((row) => String(row.article_id))
  );
  for (const row of restricted) {
    const visible = kbArticleVisibleToClients(
      {
        client_scope: 'restricted',
        restrictedClientIds: allowedByArticle.get(String(row.article_id)) ?? [],
      },
      clientIds
    );
    if (!visible) denied.add(String(row.document_id));
  }
  return denied;
}
