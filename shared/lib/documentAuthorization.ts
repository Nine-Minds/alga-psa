import { randomUUID } from 'node:crypto';
import { isMspPrincipalUserType } from '@alga-psa/types';
import type { Knex } from 'knex';
import type { IDocument, IUser } from '@alga-psa/types';
import { tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/authorization/rbac';
import { canReadPublishedKnowledgeBase } from '@alga-psa/authorization/knowledgeBasePermissions';
import {
  applyKbArticleClientScopeSql,
  kbRestrictedArticleDocuments,
} from '@alga-psa/authorization/knowledgeBaseClientScope';
import { createAssetReadContext, filterReadableAssets } from '@alga-psa/authorization/assetReadAuthorization';
import { callClient, joinCallClient, loadMergedClients, type MergedClients } from './callClients';
import { canReadCommentAttachment, isPublicAttachmentComment } from './ticketCommentAttachments';
import { deniedTaskDocuments } from './taskDocumentAuthorization';
import { deniedTaskDescriptionDrafts } from './taskDescriptionDraftAuthorization';
import { deniedInvoiceDocuments, resolvePortalDocumentInvoiceScope } from './invoiceDocumentAuthorization';
import { blockedInvoiceDocument } from '../billingClients/portalInvoiceScope';
import {
  BuiltinAuthorizationKernelProvider,
  BundleAuthorizationKernelProvider,
  RequestLocalAuthorizationCache,
  clientResolvers,
  createAuthorizationKernel,
  evaluateRelationshipTemplate,
  parentVisibleViaChildClients,
  type AuthorizationEvaluationInput,
  type AuthorizationRecord,
  type BundleAuthorizationProvider,
  type BundleNarrowingRule,
  type MutationGuardResult,
  type RelationshipRule,
  type RelationshipSqlAdapter,
} from '@alga-psa/authorization/kernel';
import {
  applyReadScope,
  resolveNarrowedReadScope,
  type NarrowedReadScope,
} from '@alga-psa/authorization/readScope';
import { createBundleNarrowingProvider } from '@alga-psa/authorization/bundles/narrowingProvider';
import { resolveAuthorizationSubject } from '@alga-psa/authorization/subject';
import { isKnownStaffReader } from './commentAudience';

// Shared by initial ticket loading and subsequent document actions.
// LEVERAGE: pattern tenant-scoped-table — document actions and shared authorization repeat this typed facade.
function tenantScopedTable(
  conn: Knex | Knex.Transaction,
  table: string,
  tenant: string,
): Knex.QueryBuilder {
  return tenantDb(conn, tenant).table(table);
}


interface DocumentAssociationRow {
  document_id: string;
  entity_id: string;
  entity_type: string;
}

interface DocumentAuthorizationInput {
  document_id: string;
  created_by?: string | null;
  is_client_visible?: boolean | null;
  audience?: string | null;
}

function applyDocumentRedactions<T extends object>(document: T, redactedFields: string[]): T {
  if (redactedFields.length === 0) {
    return document;
  }

  const redacted = { ...document } as Record<string, unknown>;
  for (const field of redactedFields) {
    delete redacted[field];
  }
  return redacted as T;
}

/**
 * Redaction is represented in the authorized document projection by removing
 * the field. An empty or null field value is still an authorized value.
 */
export function isDocumentFieldRedacted(document: object, field: string): boolean {
  return !Object.prototype.hasOwnProperty.call(document, field);
}

/**
 * `readable_via_published_parent` is held only by subjects who pass the portal KB read check
 * (`canReadPublishedKnowledgeBase`, the same predicate the portal KB actions use). Evaluated once per request.
 */
async function getDocumentBuiltinRelationshipRules(
  user: IUser,
  conn: Knex | Knex.Transaction
): Promise<RelationshipRule[]> {
  if (isMspPrincipalUserType(user.user_type)) {
    return [];
  }

  const rules: RelationshipRule[] = [{ template: 'own' }, { template: 'same_client' }];
  if (await canReadPublishedKnowledgeBase(user, conn)) {
    rules.push({ template: 'readable_via_published_parent' });
  }
  return rules;
}

/**
 * `readable_via_published_parent` is a read rule only. The kernel's mutation path starts from "the subject can read
 * the record", so without this guard a document readable solely through its published parent would also pass an
 * update/delete decision. Refused unless the subject holds the document by `own` or `same_client`.
 */
const refuseMutationGrantedOnlyByPublishedParent = (input: AuthorizationEvaluationInput): MutationGuardResult => {
  const viaParentOnly =
    evaluateRelationshipTemplate('readable_via_published_parent', input) &&
    !evaluateRelationshipTemplate('own', input) &&
    !evaluateRelationshipTemplate('same_client', input);
  return viaParentOnly
    ? {
        allowed: false,
        reasons: [{
          stage: 'mutation',
          sourceType: 'builtin',
          code: 'document_published_parent_read_only',
          message: 'A document readable only through its published parent article cannot be modified.',
        }],
      }
    : { allowed: true, reasons: [] };
};

async function resolveDocumentAuthorizationRecords(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  documents: DocumentAuthorizationInput[],
  associationOverrides: Map<string, DocumentAssociationRow[]> | undefined,
  /** The clients this subject stands for; empty for a subject with none (MSP staff). */
  readerClientIds: string[],
  deniedDocuments: Set<string>,
  readableTicketIds: Set<string>,
  callInteractionClientId?: string,
): Promise<Map<string, AuthorizationRecord>> {
  const documentIds = documents.map((doc) => doc.document_id);
  const records = new Map<string, AuthorizationRecord>();
  if (documentIds.length === 0) {
    return records;
  }

  const associations = associationOverrides
    ? documentIds.flatMap((documentId) => associationOverrides.get(documentId) ?? [])
    : await tenantScopedTable(trx, 'document_associations', tenant)
        .whereIn('document_id', documentIds)
        .select<DocumentAssociationRow[]>('document_id', 'entity_id', 'entity_type');

  const associationByDocument = new Map<string, DocumentAssociationRow[]>();
  for (const association of associations) {
    const existing = associationByDocument.get(association.document_id) ?? [];
    existing.push(association);
    associationByDocument.set(association.document_id, existing);
  }

  const contactIds = new Set<string>();
  const ticketIds = new Set<string>();
  const projectTaskIds = new Set<string>();
  const contractIds = new Set<string>();
  const quoteIds = new Set<string>();
  const invoiceIds = new Set<string>();
  const salesOrderIds = new Set<string>();
  const parentDocumentIds = new Set<string>();

  const scopedDb = tenantDb(trx, tenant);
  for (const association of associations) {
    if (association.entity_type === 'contact') {
      contactIds.add(association.entity_id);
    }
    if (association.entity_type === 'ticket') {
      ticketIds.add(association.entity_id);
    }
    if (association.entity_type === 'project_task') {
      projectTaskIds.add(association.entity_id);
    }
    if (association.entity_type === 'contract') {
      contractIds.add(association.entity_id);
    }
    if (association.entity_type === 'quote') {
      quoteIds.add(association.entity_id);
    }
    if (association.entity_type === 'invoice') {
      invoiceIds.add(association.entity_id);
    }
    if (association.entity_type === 'sales_order') {
      salesOrderIds.add(association.entity_id);
    }
    if (association.entity_type === 'document') {
      parentDocumentIds.add(association.entity_id);
    }
  }

  // Parents that are a published KB article readable by clients: their children (embedded images) are too —
  // but only when the article's own client restriction admits this subject, otherwise an embedded image is a
  // readable copy of a restricted article's content.
  const publishedParentRows = parentDocumentIds.size > 0
    ? await (() => {
        const query = tenantScopedTable(trx, 'kb_articles as ka', tenant)
          .where({ 'ka.status': 'published' })
          .whereIn('ka.audience', ['client', 'public'])
          .whereIn('ka.document_id', Array.from(parentDocumentIds))
          .select<{ document_id: string }[]>('ka.document_id');
        if (readerClientIds.length > 0) {
          applyKbArticleClientScopeSql(query, { articleAlias: 'ka', clientIds: readerClientIds, tenant });
        }
        return query;
      })()
    : [];
  const publishedParentIds = new Set(publishedParentRows.map((row) => row.document_id));

  const [
    contactClientRows,
    ticketClientRows,
    projectTaskClientRows,
    contractClientRows,
    quoteClientRows,
    invoiceClientRows,
    salesOrderClientRows,
  ] = await Promise.all([
    contactIds.size > 0
      ? tenantScopedTable(trx, 'contacts', tenant)
          .whereIn('contact_name_id', Array.from(contactIds))
          .select<{ contact_name_id: string; client_id: string | null }[]>('contact_name_id', 'client_id')
      : Promise.resolve([]),
    ticketIds.size > 0
      ? tenantScopedTable(trx, 'tickets', tenant)
          .whereIn('ticket_id', Array.from(ticketIds))
          .select<{ ticket_id: string; client_id: string | null; board_id: string | null }[]>('ticket_id', 'client_id', 'board_id')
      : Promise.resolve([]),
    projectTaskIds.size > 0
      ? tenantScopedTable(trx, 'project_tasks as pt', tenant)
          .modify((builder) => {
            scopedDb.tenantJoin(builder, 'project_phases as pp', 'pt.phase_id', 'pp.phase_id');
            scopedDb.tenantJoin(builder, 'projects as p', 'pp.project_id', 'p.project_id');
          })
          .whereIn('pt.task_id', Array.from(projectTaskIds))
          .select<{ task_id: string; client_id: string | null; project_id: string | null }[]>('pt.task_id', 'p.client_id', 'pp.project_id')
      : Promise.resolve([]),
    contractIds.size > 0
      ? tenantScopedTable(trx, 'client_contracts', tenant)
          .whereIn('contract_id', Array.from(contractIds))
          .select<{ contract_id: string; client_id: string | null }[]>('contract_id', 'client_id')
      : Promise.resolve([]),
    quoteIds.size > 0
      ? tenantScopedTable(trx, 'quotes', tenant)
          .whereIn('quote_id', Array.from(quoteIds))
          .select<{ quote_id: string; client_id: string | null }[]>('quote_id', 'client_id')
      : Promise.resolve([]),
    invoiceIds.size > 0
      ? tenantScopedTable(trx, 'invoices', tenant)
          .whereIn('invoice_id', Array.from(invoiceIds))
          .select<{ invoice_id: string; client_id: string | null }[]>('invoice_id', 'client_id')
      : Promise.resolve([]),
    salesOrderIds.size > 0
      ? tenantScopedTable(trx, 'sales_orders', tenant)
          .whereIn('so_id', Array.from(salesOrderIds))
          .select<{ so_id: string; client_id: string | null }[]>('so_id', 'client_id')
      : Promise.resolve([]),
  ]);

  // A contact or ticket can move after a call was filed. Neither the
  // existing contact nor the ticket may expand the call's client scope.
  const callClients = new Map<string, string | null>();
  if (!associationOverrides && (contactIds.size || ticketIds.size)) {
    const media = scopedDb.table('telephony_call_artifacts as a').whereIn('a.document_id', documentIds);
    scopedDb.tenantJoin(media, 'telephony_call_records as c', 'a.call_record_id', 'c.call_record_id');
    scopedDb.tenantJoin(media, 'interactions as i', 'c.interaction_id', 'i.interaction_id', { type: 'left' });
    scopedDb.tenantJoin(media, 'contacts as p', 'c.matched_contact_id', 'p.contact_name_id', { type: 'left' });
    const calls = await media.select('a.document_id', 'c.matched_client_id',
      'i.client_id as interaction_client_id', 'p.client_id as contact_client_id');
    const merged = calls.length ? await loadMergedClients(scopedDb) : new Map();
    for (const row of calls) callClients.set(row.document_id, callClient(row, merged));
  }

  const contactClientById = new Map<string, string | null>();
  for (const row of contactClientRows) {
    contactClientById.set(row.contact_name_id, row.client_id ?? null);
  }
  const ticketClientById = new Map<string, string | null>();
  const ticketBoardById = new Map<string, string | null>();
  for (const row of ticketClientRows) {
    ticketClientById.set(row.ticket_id, row.client_id ?? null);
    ticketBoardById.set(row.ticket_id, row.board_id ?? null);
  }
  const projectTaskClientById = new Map<string, string | null>();
  for (const row of projectTaskClientRows) {
    projectTaskClientById.set(row.task_id, row.client_id ?? null);
  }
  const projectTaskProjectById = new Map<string, string | null>();
  for (const row of projectTaskClientRows) {
    projectTaskProjectById.set(row.task_id, row.project_id ?? null);
  }
  const contractClientIdsByContractId = new Map<string, Set<string>>();
  for (const row of contractClientRows) {
    if (!row.client_id) continue;
    let clientIds = contractClientIdsByContractId.get(row.contract_id);
    if (!clientIds) {
      clientIds = new Set<string>();
      contractClientIdsByContractId.set(row.contract_id, clientIds);
    }
    clientIds.add(row.client_id);
  }
  const quoteClientById = new Map<string, string | null>();
  for (const row of quoteClientRows) {
    quoteClientById.set(row.quote_id, row.client_id ?? null);
  }
  const invoiceClientById = new Map<string, string | null>();
  for (const row of invoiceClientRows) {
    invoiceClientById.set(row.invoice_id, row.client_id ?? null);
  }
  const salesOrderClientById = new Map<string, string | null>();
  for (const row of salesOrderClientRows) {
    salesOrderClientById.set(row.so_id, row.client_id ?? null);
  }

  for (const document of documents) {
    const documentAssociations = associationByDocument.get(document.document_id) ?? [];
    const directClientAssociations = documentAssociations.filter((association) => association.entity_type === 'client');
    const userAssociations = documentAssociations.filter((association) => association.entity_type === 'user');
    const teamAssociations = documentAssociations.filter((association) => association.entity_type === 'team');
    const callClient = callClients.get(document.document_id);
    const contactAssociations = documentAssociations.filter((association) => association.entity_type === 'contact'
      && (callClient === undefined || (callClient && contactClientById.get(association.entity_id) === callClient)));
    const ticketAssociations = documentAssociations.filter((association) => association.entity_type === 'ticket');
    // Even an unrestricted document grant must not turn access to a
    // transferred ticket into access to the previous client's voicemail.
    // The call's own interaction does not depend on where the ticket went.
    if (!callInteractionClientId && callClient !== undefined && ticketAssociations.length
      && !ticketAssociations.some(link => callClient && ticketClientById.get(link.entity_id) === callClient
        && readableTicketIds.has(link.entity_id))) {
      deniedDocuments.add(document.document_id);
    }
    const projectTaskAssociations = documentAssociations.filter((association) => association.entity_type === 'project_task');
    const contractAssociations = documentAssociations.filter((association) => association.entity_type === 'contract');
    const quoteAssociations = documentAssociations.filter((association) => association.entity_type === 'quote');
    const invoiceAssociations = documentAssociations.filter((association) => association.entity_type === 'invoice');
    const salesOrderAssociations = documentAssociations.filter((association) => association.entity_type === 'sales_order');

    const ownerFromUserAssociation = userAssociations[0]?.entity_id ?? null;
    const ownerViaContactMatch =
      user.contact_id && contactAssociations.some((association) => association.entity_id === user.contact_id)
        ? user.user_id
        : null;

    // A document can be linked to multiple clients via any combination of direct
    // client, contact, ticket, project_task, contract, quote, invoice, and
    // sales_order associations. Gather every candidate client_id, then prefer the
    // viewer's own clientId when it matches so the kernel's `same_client` rule
    // authorizes the viewer.
    const candidateClientIds = new Set<string>();
    for (const association of directClientAssociations) {
      candidateClientIds.add(association.entity_id);
    }
    for (const association of contactAssociations) {
      const clientId = contactClientById.get(association.entity_id);
      if (clientId) candidateClientIds.add(clientId);
    }
    for (const association of ticketAssociations) {
      const clientId = ticketClientById.get(association.entity_id);
      if (clientId) candidateClientIds.add(clientId);
    }
    for (const association of projectTaskAssociations) {
      const clientId = projectTaskClientById.get(association.entity_id);
      if (clientId) candidateClientIds.add(clientId);
    }
    for (const association of contractAssociations) {
      const contractClientIds = contractClientIdsByContractId.get(association.entity_id);
      if (!contractClientIds) continue;
      for (const clientId of contractClientIds) {
        candidateClientIds.add(clientId);
      }
    }
    for (const association of quoteAssociations) {
      const clientId = quoteClientById.get(association.entity_id);
      if (clientId) candidateClientIds.add(clientId);
    }
    for (const association of invoiceAssociations) {
      const clientId = invoiceClientById.get(association.entity_id);
      if (clientId) candidateClientIds.add(clientId);
    }
    for (const association of salesOrderAssociations) {
      const clientId = salesOrderClientById.get(association.entity_id);
      if (clientId) candidateClientIds.add(clientId);
    }

    if (callClient !== undefined) {
      for (const id of candidateClientIds) if (id !== callClient) candidateClientIds.delete(id);
    }
    if (callInteractionClientId) {
      candidateClientIds.clear();
      candidateClientIds.add(callInteractionClientId);
    }

    const clientId = user.clientId && candidateClientIds.has(user.clientId)
      ? user.clientId
      : (candidateClientIds.values().next().value ?? null);

    records.set(document.document_id, {
      // Every client the document reaches, for subjects with no client of their own (see authorizeAndRedactDocuments).
      candidateClientIds: Array.from(candidateClientIds),
      id: document.document_id,
      ownerUserId: ownerFromUserAssociation ?? ownerViaContactMatch ?? document.created_by ?? null,
      assignedUserIds: Array.from(new Set(userAssociations.map((association) => association.entity_id))),
      clientId,
      teamIds: Array.from(new Set(teamAssociations.map((association) => association.entity_id))),
      is_client_visible: document.is_client_visible === true,
      // The stored audience (`shared_audience` guard). Absent stays absent, so the guard fails closed.
      audience: document.audience,
      // True when a `document` association points at a published client/public KB article (readable_via_published_parent).
      readableViaPublishedParent: documentAssociations.some(
        (association) => association.entity_type === 'document' && publishedParentIds.has(association.entity_id)
      ),
      // The tickets the document is attached to, for the seat resolver's record guards. A ticket that no longer
      // exists is not listed, as the SQL facet (`applyAttachedTickets`) joins to tickets.
      attachedTickets: ticketAssociations.flatMap(({ entity_id }) => {
        const ticketClient = ticketClientById.get(entity_id);
        if (ticketClient === undefined) return [];
        return [{
          clientId: callClient === undefined || ticketClient === callClient ? ticketClient : null,
          boardId: ticketBoardById.get(entity_id) ?? null,
        }];
      }),
      // The project tasks the document is attached to, for `attached_parents_in_scope`. A task that no longer
      // exists (or whose phase or project row is gone) is not listed, as the SQL facet (`applyAttachedProjectTasks`)
      // inner-joins project_tasks, project_phases and projects; a listed task with no project id fails the guard.
      attachedProjectTasks: projectTaskAssociations.flatMap(({ entity_id }) =>
        projectTaskProjectById.has(entity_id) ? [{ projectId: projectTaskProjectById.get(entity_id) ?? null }] : []),
    });
  }

  return records;
}

/** Authorize a note document before it has a stored row or association. */
export async function authorizeAssetNoteDocumentCreate(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  clientId: string | null
): Promise<boolean> {
  const requestCache = new RequestLocalAuthorizationCache();
  const subject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
  const kernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider(),
    bundleProvider: createBundleNarrowingProvider(trx),
    rbacEvaluator: async () => true,
  });
  return (await kernel.authorizeMutation({
    resource: { type: 'document', action: 'create' },
    subject,
    // The facts the stored note will carry. Record guards deny when one is absent.
    record: {
      clientId, ownerUserId: user.user_id, is_client_visible: false,
      audience: 'organization_private', attachedTickets: [], attachedProjectTasks: [],
    },
    requestCache,
    knex: trx,
  })).allowed;
}

export type DocumentAuthorizationAction = 'read' | 'update' | 'delete';
export interface DocumentReadOptions {
  allowServiceRequestCommentAttachments?: boolean;
}

export interface AuthorizedDocumentWithRedactions<T extends IDocument = IDocument> {
  document: T;
  redactedFields: string[];
}

export async function authorizeAndRedactDocuments<T extends IDocument>(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  documents: T[],
  verifiedRecipientLifecycleAccess?: (documentId: string) => Promise<boolean>,
  associationOverrides?: Map<string, DocumentAssociationRow[]>,
  options?: DocumentReadOptions,
): Promise<T[]> {
  return authorizeAndRedactDocumentsForAction(
    trx, tenant, user, documents, 'read', verifiedRecipientLifecycleAccess, associationOverrides, undefined, options
  );
}

export interface AuthorizeDocumentsOptions extends DocumentReadOptions {
  /** Optional already-resolved bundle rules for the subject so multi-document callers avoid re-querying per row. */
  preloadedBundleRules?: readonly BundleNarrowingRule[];
  /** See {@link authorizeAndRedactDocumentsForAction}. */
  callInteractionClientId?: string;
}

/**
 * Like {@link authorizeAndRedactDocuments}, but preserves each admitted document's exact
 * per-document `redactedFields` from its canonical kernel decision (including table-prefixed
 * aliases such as `documents.content` or `document_block_content.block_data`) so callers such
 * as search can project fields per record without unioning rules across unrelated records.
 */
export async function authorizeDocumentsWithRedactions<T extends IDocument>(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  documents: T[],
  verifiedRecipientLifecycleAccess?: (documentId: string) => Promise<boolean>,
  associationOverrides?: Map<string, DocumentAssociationRow[]>,
  options?: AuthorizeDocumentsOptions
): Promise<AuthorizedDocumentWithRedactions<T>[]> {
  return authorizeAndRedactDocumentsForActionWithDecisions(
    trx, tenant, user, documents, 'read', verifiedRecipientLifecycleAccess, associationOverrides, options
  );
}

/**
 * The documents the user may perform `action` on, with the read redactions applied.
 *
 * Every action starts from the read decision: it carries the redaction set and the document-specific
 * read checks (asset links, client visibility, comment attachments). `update` and `delete` are then
 * decided by the kernel's mutation path, which itself refuses a record the subject's read rules do not
 * allow before it evaluates the write rules. Coarse document RBAC stays with the caller.
 *
 * `callInteractionClientId` is for call media reached through the call's own interaction. The caller
 * must have checked that the user can read that interaction and that it is still on the call's client. It
 * replaces ticket access for a read only; every other document rule applies, against that client.
 */
export async function authorizeAndRedactDocumentsForAction<T extends IDocument>(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  documents: T[],
  action: DocumentAuthorizationAction,
  verifiedRecipientLifecycleAccess?: (documentId: string) => Promise<boolean>,
  associationOverrides?: Map<string, DocumentAssociationRow[]>,
  callInteractionClientId?: string,
  options?: DocumentReadOptions,
): Promise<T[]> {
  const entries = await authorizeAndRedactDocumentsForActionWithDecisions(
    trx, tenant, user, documents, action, verifiedRecipientLifecycleAccess, associationOverrides,
    { callInteractionClientId, allowServiceRequestCommentAttachments: options?.allowServiceRequestCommentAttachments }
  );
  return entries.map((entry) => entry.document);
}

export async function authorizeAndRedactDocumentsForActionWithDecisions<T extends IDocument>(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  documents: T[],
  action: DocumentAuthorizationAction,
  verifiedRecipientLifecycleAccess?: (documentId: string) => Promise<boolean>,
  associationOverrides?: Map<string, DocumentAssociationRow[]>,
  options?: AuthorizeDocumentsOptions
): Promise<AuthorizedDocumentWithRedactions<T>[]> {
  if (documents.length === 0) {
    return [];
  }

  // Document RBAC belongs to callers (see rbacEvaluator below): verified mailbox
  // recipients hold no roles yet are granted access through the lifecycle check.
  // Every associated asset must be readable, regardless of other associations.
  const assetLinks = associationOverrides
    ? documents.flatMap((document) => associationOverrides.get(document.document_id) ?? [])
        .filter((association) => association.entity_type === 'asset')
    : await tenantScopedTable(trx, 'document_associations', tenant)
        .where({ entity_type: 'asset' }).whereIn('document_id', documents.map(doc => doc.document_id))
        .select<DocumentAssociationRow[]>('document_id', 'entity_id', 'entity_type');
  const readableAssetIds = new Set<string>();
  if (assetLinks.length && await hasPermission({ ...user, tenant }, 'asset', 'read', trx)) {
    const ids = [...new Set(assetLinks.map(link => link.entity_id))];
    const assets = await tenantScopedTable(trx, 'assets', tenant).whereIn('asset_id', ids)
      .select<Array<{ asset_id: string; client_id: string | null }>>('asset_id', 'client_id');
    const context = await createAssetReadContext(trx, tenant, user);
    for (const asset of await filterReadableAssets(trx, tenant, context, assets)) readableAssetIds.add(asset.asset_id);
  }
  const deniedDocuments = new Set(assetLinks.filter(link => !readableAssetIds.has(link.entity_id)).map(link => link.document_id));
  const readableTicketIds = new Set<string>();
  const interactionClientId = action === 'read' ? options?.callInteractionClientId : undefined;
  const ticketAccessSubstitute = interactionClientId ? async () => true : verifiedRecipientLifecycleAccess;
  const allowSubmissionLink = action === 'read' && options?.allowServiceRequestCommentAttachments === true;
  const attachmentTicketAccess = new Map<string, Promise<boolean>>();
  const attachmentAccess = new Map<string, Promise<boolean>>();
  const readCommentAttachment = (documentId: string) => {
    let access = attachmentAccess.get(documentId);
    if (!access) {
      access = canReadCommentAttachment(trx, tenant, user, documentId, attachmentTicketAccess, {
        allowSubmissionLink,
      });
      attachmentAccess.set(documentId, access);
    }
    return access;
  };
  const linkedAttachmentAccess = allowSubmissionLink && user.user_type === 'client'
    ? async (documentId: string, ticketId: string) => {
        const registered = await tenantDb(trx, tenant).table('ticket_comment_attachments')
          .where({ document_id: documentId, ticket_id: ticketId }).first('attachment_id');
        return Boolean(registered && await readCommentAttachment(documentId));
      }
    : undefined;
  for (const id of await deniedTaskDocuments(trx, tenant, user, documents, associationOverrides,
    action === 'read' ? ticketAccessSubstitute : undefined, readableTicketIds, linkedAttachmentAccess)) deniedDocuments.add(id);
  // Uncommitted task-description images belong to their editor's uploader.
  // This narrows the normal document policy; it never grants document access.
  for (const id of await deniedTaskDescriptionDrafts(trx, tenant, user.user_id, documents.map(doc => doc.document_id), action)) {
    deniedDocuments.add(id);
  }
  // An invoice of a billing profile the portal contact may not see.
  for (const id of await deniedInvoiceDocuments(trx, tenant, user, documents.map(doc => doc.document_id), associationOverrides)) {
    deniedDocuments.add(id);
  }

  const requestCache = new RequestLocalAuthorizationCache();
  // A failed lookup propagates: a subject that cannot be resolved gets no decision, hence no access.
  const authorizationSubject = await resolveAuthorizationSubject(trx, { tenant, user, requestCache });
  const relationshipRules = await getDocumentBuiltinRelationshipRules(user, trx);
  const selectedClientIds = user.clientId ? [user.clientId] : undefined;

  const preloadedRules = options?.preloadedBundleRules;
  const narrowing: { bundleProvider: BundleAuthorizationProvider } = {
    bundleProvider: createBundleNarrowingProvider(trx),
    // Rules the caller already loaded for this subject replace the per-decision load.
    ...(preloadedRules
      ? { bundleProvider: new BundleAuthorizationKernelProvider({ resolveRules: async () => [...preloadedRules] }) }
      : {}),
  };

  const authorizationKernel = createAuthorizationKernel({
    builtinProvider: new BuiltinAuthorizationKernelProvider({
      relationshipRules,
      // Only a subject that holds the rule can be refused by it; MSP subjects carry no relationship rules.
      mutationGuards: relationshipRules.some((rule) => rule.template === 'readable_via_published_parent')
        ? [refuseMutationGrantedOnlyByPublishedParent]
        : [],
    }),
    ...narrowing,
    rbacEvaluator: async () => true,
  });
  // A client-portal subject stands for its own client. Nothing else narrows a document by a KB restriction:
  // MSP staff read every article, and a seat technician's articles are bounded by the kernel guard
  // (knowledgeBaseReadAuthorization), not by the document tables.
  const readerClientIds = user.user_type === 'client' && user.clientId ? [user.clientId] : [];
  const authorizationRecords = await resolveDocumentAuthorizationRecords(
    trx,
    tenant,
    user,
    documents.map((document) => ({
      document_id: document.document_id,
      created_by: document.created_by,
      is_client_visible: document.is_client_visible,
      audience: document.audience,
    })),
    associationOverrides,
    readerClientIds,
    deniedDocuments,
    readableTicketIds,
    interactionClientId,
  );

  // The article's OWN document carries the body, so a direct document or file URL must be refused too —
  // and a `document_associations` row naming this client (the Hudu KB import writes one) must not bypass a
  // restriction to somebody else.
  const restrictedByArticle = readerClientIds.length > 0
    ? await kbRestrictedArticleDocuments(trx, tenant, documents.map((document) => document.document_id), readerClientIds)
    : new Set<string>();

  // Batch-load attachment & draft metadata for multi-document batches so ordinary documents
  // (no comment attachment row) avoid 2×N per-document queries while preserving exact checks.
  const documentIds = documents.map((document) => document.document_id);
  let attachmentByDocId: Map<string, Record<string, any>> | undefined;
  let draftDocIds: Set<string> | undefined;
  if (!verifiedRecipientLifecycleAccess && documentIds.length > 1) {
    const [attachmentRows, draftRows] = await Promise.all([
      tenantScopedTable(trx, 'ticket_comment_attachments', tenant)
        .whereIn('document_id', documentIds)
        .select<Array<Record<string, any>>>('*'),
      tenantScopedTable(trx, 'comment_attachment_drafts', tenant)
        .whereIn('document_id', documentIds)
        .select<Array<{ document_id: string }>>('document_id'),
    ]);
    attachmentByDocId = new Map();
    for (const row of attachmentRows) {
      if (typeof row.document_id === 'string' && !attachmentByDocId.has(row.document_id)) {
        attachmentByDocId.set(row.document_id, row);
      }
    }
    draftDocIds = new Set(draftRows.map((row) => row.document_id));
  }
  const fastPassUnattachedDoc =
    (user.user_type !== undefined && user.user_type !== 'internal')
    || isKnownStaffReader(user as { user_id: string; seat_reader?: boolean | null });

  const decisions = await Promise.all(
    documents.map(async (document) => {
      const evaluateDocumentRead = (candidateRecord: AuthorizationRecord) =>
        authorizationKernel.authorizeResource({
          subject: authorizationSubject,
          resource: {
            type: 'document',
            action: 'read',
            id: document.document_id,
          },
          record: candidateRecord,
          selectedClientIds,
          requestCache,
          knex: trx,
        });
      const record = authorizationRecords.get(document.document_id) ?? {
        id: document.document_id,
        ownerUserId: document.created_by ?? null,
        is_client_visible: document.is_client_visible === true,
        audience: document.audience,
        // No resolved record means no associations were read: like attachedTickets, this path claims none.
        attachedTickets: [],
        attachedProjectTasks: [],
      };

      // LEVERAGE: friction record-single-client — AuthorizationRecord carries one clientId, so "any client" has to be
      // re-derived here by evaluating the kernel once per candidate; a records-with-client-set facet would absorb it.
      // A document reachable from several clients is readable when ANY of them is in scope
      // (PRD Open Question 1). The record carries one client, so a subject with no client of its
      // own is evaluated against each candidate in turn; which one came first must not decide.
      // A client-portal subject keeps its single preferred candidate, exactly as before.
      const candidateClientIds = Array.isArray(record.candidateClientIds) ? (record.candidateClientIds as string[]) : [];
      const recordsToTry: AuthorizationRecord[] =
        !user.clientId && candidateClientIds.length > 1
          ? candidateClientIds.map((candidate) => ({ ...record, clientId: candidate }))
          : [record];
      let decidingRecord = recordsToTry[0]!;
      let decision = await evaluateDocumentRead(decidingRecord);
      for (let index = 1; index < recordsToTry.length && !decision.allowed; index += 1) {
        decidingRecord = recordsToTry[index]!;
        decision = await evaluateDocumentRead(decidingRecord);
      }
      // LEVERAGE: friction mutation-decision-without-read-view — a write needs the read redactions and the mutation verdict, so read is evaluated here and again inside authorizeMutation; a kernel decision that returns both would remove the second pass.
      // The mutation verdict is taken against the client record that granted the read.
      const mutationAllowed = action === 'read' || !decision.allowed || (
        await authorizationKernel.authorizeMutation({
          subject: authorizationSubject,
          resource: { type: 'document', action, id: document.document_id },
          record: decidingRecord,
          selectedClientIds,
          requestCache,
          knex: trx,
        })
      ).allowed;

      const isClientVisible = record.is_client_visible === true;
      const isOwnedBySubject = record.ownerUserId === authorizationSubject.userId;
      const deniedByClientVisibility =
        user.user_type === 'client' && !isOwnedBySubject && !isClientVisible;

      let lifecycleAllowed = false;
      if (decision.allowed && mutationAllowed && !deniedDocuments.has(document.document_id)
        && !restrictedByArticle.has(document.document_id) && !deniedByClientVisibility) {
        if (verifiedRecipientLifecycleAccess) {
          lifecycleAllowed = await verifiedRecipientLifecycleAccess(document.document_id);
        } else if (
          attachmentByDocId
          && draftDocIds
          && fastPassUnattachedDoc
          && !attachmentByDocId.has(document.document_id)
          && !draftDocIds.has(document.document_id)
        ) {
          lifecycleAllowed = true;
        } else {
          lifecycleAllowed = await readCommentAttachment(document.document_id);
        }
      }

      return {
        allowed: lifecycleAllowed,
        redactedFields: decision.redactedFields,
      };
    })
  );

  const authorizedDocuments: AuthorizedDocumentWithRedactions<T>[] = [];
  for (let index = 0; index < documents.length; index += 1) {
    const document = documents[index];
    const decision = decisions[index];
    if (!document || !decision?.allowed) {
      continue;
    }
    const attachment = attachmentByDocId
      ? attachmentByDocId.get(document.document_id)
      : await tenantDb(trx, tenant).table('ticket_comment_attachments')
          .where({ document_id: document.document_id }).first();
    const annotated = attachment ? { ...document, comment_attachment_is_public:
      attachment.state === 'attached' && Boolean(attachment.comment_id) &&
      await isPublicAttachmentComment(trx, tenant, attachment.comment_id, attachment.ticket_id),
    } : document;
    authorizedDocuments.push({
      document: applyDocumentRedactions(annotated, decision.redactedFields),
      redactedFields: [...decision.redactedFields],
    });
  }

  return authorizedDocuments;
}

/**
 * Evaluate a proposed document association with the same relationship rules used for
 * persisted documents. Callers use this before inserting either the document or its
 * association, so an unauthorized target cannot leave partial state behind.
 */
export async function canAuthorizeDocumentAssociation(
  trx: Knex.Transaction,
  tenant: string,
  user: IUser,
  entityId: string,
  entityType: string
): Promise<boolean> {
  // The lifecycle authorizer also checks ticket_comment_attachments.document_id,
  // which is a UUID column even for an unpersisted association candidate.
  const documentId = randomUUID();
  const candidate = {
    document_id: documentId,
    tenant,
    document_name: '',
    type_id: null,
    user_id: '',
    order_number: 0,
    created_by: '',
    // The persisted document will be owned by the creator. For a client principal,
    // allow the relationship kernel to decide the target association itself here;
    // otherwise the read authorizer's private-document guard would reject every
    // proposed client association before same-client rules can run.
    is_client_visible: user.user_type === 'client',
  } as IDocument;
  const association: DocumentAssociationRow = { document_id: documentId, entity_id: entityId, entity_type: entityType };
  const authorized = await authorizeAndRedactDocuments(
    trx,
    tenant,
    user,
    [candidate],
    undefined,
    new Map([[documentId, [association]]])
  );
  return authorized.length === 1;
}

// ---------------------------------------------------------------------------
// SQL facet of the document read decision.
//
// `authorizeAndRedactDocuments` decides record by record. A list, a folder tree or an
// entity-type filter needs the same decision inside the query, so counts, pages and the
// structure around them are computed over readable documents only. The adapter below maps
// the kernel's relationship templates onto the document tables; the kernel compiles them.
//
// How each template decides for a document (record facet = resolveDocumentAuthorizationRecords):
//   client templates : some association resolves, through the document_entity resolver, to an
//                      in-scope client. A document with no client association has no client:
//                      the record check gives it clientId null, which no client template matches.
//   own              : the first `user` association, else the contact-match, else created_by.
//   assigned/managed : the `user` associations.      same_team : the `team` associations.
//   client_visible_only : documents.is_client_visible = true.
// ---------------------------------------------------------------------------

export interface DocumentSqlAdapterOptions {
  /** Alias of `documents` in the query being narrowed. */
  documentAlias: string;
  /** The subject's contact, for the contact-match ownership of a client-portal user. */
  contactId?: string | null;
  /**
   * The clients the subject stands for, for the KB client restriction. Empty for a subject with none
   * (MSP staff), which reads every article.
   */
  readerClientIds?: string[];
  /**
   * The tenant being read. When given, every subquery also pins its own relations to it as a constant, besides
   * correlating on `${documentAlias}.tenant`. Citus plans a query on one shard only when it can see every relation
   * restricted to the same tenant value, and it does not carry the correlation into a subquery that sits under an
   * OR (client-visible OR attached to an in-scope ticket) next to a NOT EXISTS: without the constant the seat
   * technician's document list fails with "complex joins are only supported when all distributed tables are
   * co-located and joined on their distribution columns".
   */
  tenant?: string;
  /** From `loadMergedClients`, so calls made before a client merge stay readable after it. */
  mergedClients?: MergedClients;
}

export function createDocumentRelationshipSqlAdapter(options: DocumentSqlAdapterOptions): RelationshipSqlAdapter {
  const { documentAlias: d, tenant } = options;
  const readerClientIds = options.readerClientIds ?? [];
  const pinTenant = (builder: Knex.QueryBuilder, ...aliases: string[]) => {
    if (tenant) for (const alias of aliases) builder.where(`${alias}.tenant`, tenant);
  };
  const associationOfType = (builder: Knex.QueryBuilder, type: string, entityIds: string[], alias: string) =>
    builder.whereExists(function association(this: Knex.QueryBuilder) {
      this.select(this.client.raw('1'))
        .from(`document_associations as ${alias}`)
        .whereRaw('?? = ??', [`${alias}.tenant`, `${d}.tenant`])
        .whereRaw('?? = ??', [`${alias}.document_id`, `${d}.document_id`])
        .where(`${alias}.entity_type`, type)
        .whereIn(`${alias}.entity_id`, entityIds);
      pinTenant(this, alias);
    });
  // SQL counterpart of the call-client check above, including lists and
  // counts computed before per-document authorization.
  const excludeForeignCalls = (builder: Knex.QueryBuilder, clientIds: string[] | Knex.QueryBuilder) =>
    builder.whereNotExists(function foreignCall(this: Knex.QueryBuilder) {
      this.select(this.client.raw('1')).from('telephony_call_artifacts as scope_media')
        .join('telephony_call_records as scope_call', function callJoin(this: Knex.JoinClause) {
          this.on('scope_call.tenant', 'scope_media.tenant').andOn('scope_call.call_record_id', 'scope_media.call_record_id');
        })
        .whereRaw('?? = ??', ['scope_media.tenant', `${d}.tenant`])
        .whereRaw('?? = ??', ['scope_media.document_id', `${d}.document_id`]);
      const client = joinCallClient(this, 'scope_call', options.mergedClients ?? new Map(), tenant);
      // One raw clause: whereNotIn binds its values before those of a raw column.
      const inScope = Array.isArray(clientIds) ? '= any(?::uuid[])' : 'in ?';
      this.whereRaw(`(${client.sql} ${inScope}) is not true`, [...client.bindings, clientIds] as Knex.RawBinding[]);
      pinTenant(this, 'scope_media', 'scope_call');
    });

  const denyUnless = (builder: Knex.QueryBuilder, ids: string[], apply: (nonEmpty: string[]) => void) => {
    const nonEmpty = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)));
    if (nonEmpty.length === 0) builder.whereRaw('1 = 0');
    else apply(nonEmpty);
  };

  return {
    clientVisibleColumn: `${d}.is_client_visible`,
    // A document's audience vocabulary (shared_it/requester/organization_private) differs from a knowledge base
    // article's; one column field serves both because each guard names the values it accepts.
    audienceColumn: `${d}.audience`,
    // LEVERAGE: pattern attached-parent-hook — near-copy of applyAttachedTickets: a document_associations subquery
    // per parent kind with tenant-matched joins; a parent-kind-parameterised hook would absorb both.
    applyAttachedProjectTasks(builder, projectIds) {
      // NOT EXISTS an attached task whose project is not listed. Inner joins to tasks, phases and projects mirror the
      // JS record, which drops a task missing any of them; `coalesce` makes an unresolved project outside the list
      // rather than unknown. Arrays, so an empty list matches nothing and every attached task is outside.
      builder.whereNotExists(function attachedTask(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('document_associations as scope_dp')
          .join('project_tasks as scope_pt', function taskJoin(this: Knex.JoinClause) {
            this.on('scope_pt.tenant', 'scope_dp.tenant').andOn('scope_pt.task_id', 'scope_dp.entity_id');
          })
          .join('project_phases as scope_pp', function phaseJoin(this: Knex.JoinClause) {
            this.on('scope_pp.tenant', 'scope_pt.tenant').andOn('scope_pp.phase_id', 'scope_pt.phase_id');
          })
          .join('projects as scope_p', function projectJoin(this: Knex.JoinClause) {
            this.on('scope_p.tenant', 'scope_pp.tenant').andOn('scope_p.project_id', 'scope_pp.project_id');
          })
          .whereRaw('?? = ??', ['scope_dp.tenant', `${d}.tenant`])
          .whereRaw('?? = ??', ['scope_dp.document_id', `${d}.document_id`])
          .where('scope_dp.entity_type', 'project_task')
          .whereRaw('not coalesce(scope_pp.project_id::text = any(?::text[]), false)', [projectIds]);
        pinTenant(this, 'scope_dp', 'scope_pt', 'scope_pp', 'scope_p');
      });
    },
    applyAttachedTickets(builder, scope, quantifier) {
      // In scope = the ticket's client AND board are listed. `coalesce` makes a ticket with no board outside the
      // scope instead of unknown, which is how the JS facet reads it. Arrays, so an empty list matches nothing.
      const inScope = 'coalesce(t.client_id::text = any(?::text[]) and t.board_id::text = any(?::text[]), false)';
      const params = [scope.clientIds, scope.boardIds];
      const exists = (negate: boolean) => (this_: Knex.QueryBuilder) => {
        const attached = function attachedTicket(this: Knex.QueryBuilder) {
          this.select(this.client.raw('1'))
            .from('document_associations as scope_dt')
            .join('tickets as t', function ticketJoin(this: Knex.JoinClause) {
              this.on('t.tenant', 'scope_dt.tenant').andOn('t.ticket_id', 'scope_dt.entity_id');
            })
            .whereRaw('?? = ??', ['scope_dt.tenant', `${d}.tenant`])
            .whereRaw('?? = ??', ['scope_dt.document_id', `${d}.document_id`])
            .where('scope_dt.entity_type', 'ticket')
            .whereRaw(negate ? `not ${inScope}` : inScope, params);
          pinTenant(this, 'scope_dt', 't');
          if (!negate) excludeForeignCalls(this, scope.clientIds);
        };
        if (negate) this_.whereNotExists(attached);
        else this_.whereExists(attached);
      };
      exists(quantifier === 'every')(builder);
    },
    applyReadableViaPublishedParent(builder) {
      // SQL facet of resolveDocumentAuthorizationRecords' publishedParentIds; both joins are tenant-matched.
      builder.whereExists(function publishedParent(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('document_associations as scope_parent')
          .join('kb_articles as scope_kb', function articleJoin(this: Knex.JoinClause) {
            this.on('scope_kb.tenant', 'scope_parent.tenant').andOn('scope_kb.document_id', 'scope_parent.entity_id');
          })
          .whereRaw('?? = ??', ['scope_parent.tenant', `${d}.tenant`])
          .whereRaw('?? = ??', ['scope_parent.document_id', `${d}.document_id`])
          .where('scope_parent.entity_type', 'document')
          .where('scope_kb.status', 'published')
          .whereIn('scope_kb.audience', ['client', 'public'])
          .where(`${d}.is_client_visible`, true);
        // The parent article's own client restriction, same predicate as the record facet.
        if (readerClientIds.length > 0) {
          applyKbArticleClientScopeSql(this, { articleAlias: 'scope_kb', clientIds: readerClientIds, tenant });
        }
        pinTenant(this, 'scope_parent', 'scope_kb');
      });
    },
    applyClients(builder, clientIds) {
      parentVisibleViaChildClients(
        { table: 'document_associations', parentKeyColumn: 'document_id', alias: 'scope_da' },
        { tenantRef: `${d}.tenant`, keyRef: `${d}.document_id`, tenant }
      )(builder, clientIds);
      excludeForeignCalls(builder, clientIds);
    },
    applyAssignedUsers(builder, userIds) {
      denyUnless(builder, userIds, (ids) => associationOfType(builder, 'user', ids, 'scope_assigned'));
    },
    applyTeams(builder, teamIds) {
      denyUnless(builder, teamIds, (ids) => associationOfType(builder, 'team', ids, 'scope_team'));
    },
    applyOwnerUsers(builder, userIds) {
      denyUnless(builder, userIds, (ids) => {
        builder.where(function ownedBy(this: Knex.QueryBuilder) {
          // An explicit `user` association owns the document ...
          associationOfType(this, 'user', ids, 'scope_owner');
          // ... and only a document with none falls back to the contact-match, then the creator.
          this.orWhere(function fallbackOwner(this: Knex.QueryBuilder) {
            this.whereNotExists(function noUserAssociation(this: Knex.QueryBuilder) {
              this.select(this.client.raw('1'))
                .from('document_associations as scope_no_owner')
                .whereRaw('?? = ??', ['scope_no_owner.tenant', `${d}.tenant`])
                .whereRaw('?? = ??', ['scope_no_owner.document_id', `${d}.document_id`])
                .where('scope_no_owner.entity_type', 'user');
              pinTenant(this, 'scope_no_owner');
            }).where(function contactOrCreator(this: Knex.QueryBuilder) {
              if (options.contactId) {
                this.whereExists(function contactMatch(this: Knex.QueryBuilder) {
                  this.select(this.client.raw('1'))
                    .from('document_associations as scope_contact')
                    .whereRaw('?? = ??', ['scope_contact.tenant', `${d}.tenant`])
                    .whereRaw('?? = ??', ['scope_contact.document_id', `${d}.document_id`])
                    .where('scope_contact.entity_type', 'contact')
                    .where('scope_contact.entity_id', options.contactId as string);
                  pinTenant(this, 'scope_contact');
                  const client = this.client.queryBuilder().from('contacts as owner_contact').select('client_id')
                    .whereRaw('owner_contact.tenant = scope_contact.tenant')
                    .whereRaw('owner_contact.contact_name_id = scope_contact.entity_id').whereNotNull('client_id');
                  pinTenant(client, 'owner_contact');
                  excludeForeignCalls(this, client);
                }).orWhereIn(`${d}.created_by`, ids);
              } else {
                this.whereIn(`${d}.created_by`, ids);
              }
            });
          });
        });
      });
    },
  };
}

export interface DocumentReadScope {
  /** Narrow a query over `documents` (aliased `documentAlias`) to documents the subject may read. */
  apply(query: Knex.QueryBuilder, documentAlias: string): void;
  /**
   * Narrow a query over `document_folders` (aliased `folderAlias`) to folders whose ENTITY the
   * subject may read, by the same rules: a folder made for an entity (ensureEntityFolders)
   * follows that entity's client. A folder with no entity matches nothing.
   */
  applyToEntityFolders(query: Knex.QueryBuilder, folderAlias: string): void;
}

/**
 * A KB article's own document carries the body, so a list, a folder tree or a direct document/file URL
 * must not reach one restricted to other clients. Same predicate as the record facet, correlated here:
 * NOT EXISTS of "restricted AND not mine", so an unrestricted article is untouched.
 */
function excludeRestrictedKbArticleDocuments(
  query: Knex.QueryBuilder,
  documentAlias: string,
  tenant: string,
  readerClientIds: string[]
): void {
  if (readerClientIds.length === 0) return;
  query.whereNotExists(function restrictedArticle(this: Knex.QueryBuilder) {
    this.select(this.client.raw('1'))
      .from('kb_articles as scope_restricted')
      .whereRaw('?? = ??', ['scope_restricted.tenant', `${documentAlias}.tenant`])
      .whereRaw('?? = ??', ['scope_restricted.document_id', `${documentAlias}.document_id`])
      .where('scope_restricted.client_scope', 'restricted')
      .where('scope_restricted.tenant', tenant)
      .whereNotExists(function allowedForReader(this: Knex.QueryBuilder) {
        this.select(this.client.raw('1'))
          .from('kb_article_clients as scope_restricted_kac')
          .whereRaw('?? = ??', ['scope_restricted_kac.tenant', 'scope_restricted.tenant'])
          .whereRaw('?? = ??', ['scope_restricted_kac.article_id', 'scope_restricted.article_id'])
          .whereIn('scope_restricted_kac.client_id', readerClientIds)
          .where('scope_restricted_kac.tenant', tenant);
      });
  });
}

/**
 * The subject's document read scope, or null when nothing narrows it: add no clause, and no
 * query beyond the S2 tenant probe has been made.
 *
 * A CLIENT-PORTAL subject is always narrowed now, even with no bundle rule for documents: the KB
 * client restriction bounds it on its own. Returning null there would have left a list, a folder tree
 * or a count showing a restricted article's document, with only the per-record check behind it.
 */
export async function resolveDocumentReadScope(
  conn: Knex | Knex.Transaction,
  tenant: string,
  user: IUser
): Promise<DocumentReadScope | null> {
  const scope: NarrowedReadScope | null = await resolveNarrowedReadScope(conn, {
    tenant,
    user,
    resourceType: 'document',
  });
  const readerClientIds = user.user_type === 'client' && user.clientId ? [user.clientId] : [];
  // Lists and counts must agree with the per-record invoice restriction.
  const invoiceScope = await resolvePortalDocumentInvoiceScope(conn, tenant, user);
  const excludeBlockedInvoices = (query: Knex.QueryBuilder, documentAlias: string) => {
    if (invoiceScope) query.whereNotExists(blockedInvoiceDocument(documentAlias, tenant, invoiceScope));
  };
  if (!scope) {
    if (readerClientIds.length === 0 && !invoiceScope) return null;
    // Nothing else narrows this portal subject, so the restriction is the whole clause.
    return {
      apply(query, documentAlias) {
        excludeRestrictedKbArticleDocuments(query, documentAlias, tenant, readerClientIds);
        excludeBlockedInvoices(query, documentAlias);
      },
      applyToEntityFolders() {
        // A folder is not an article; the restriction says nothing about one.
      },
    };
  }

  const builtinRules = await getDocumentBuiltinRelationshipRules(user, conn);
  const mergedClients = await loadMergedClients(tenantDb(conn, tenant));
  return {
    apply(query, documentAlias) {
      applyReadScope(query, scope, {
        resourceType: 'document',
        builtinRules,
        adapter: createDocumentRelationshipSqlAdapter({
          documentAlias,
          contactId: user.contact_id,
          tenant,
          readerClientIds,
          mergedClients,
        }),
      });
      excludeRestrictedKbArticleDocuments(query, documentAlias, tenant, readerClientIds);
      excludeBlockedInvoices(query, documentAlias);
    },
    applyToEntityFolders(query, folderAlias) {
      const folderAdapter: RelationshipSqlAdapter = {
        clientVisibleColumn: `${folderAlias}.is_client_visible`,
        applyAssignedUsers: (builder) => builder.whereRaw('1 = 0'),
        applyClients: (builder, clientIds) =>
          clientResolvers.applyClients(
            builder,
            'document_entity',
            {
              tenantRef: `${folderAlias}.tenant`,
              discriminatorRef: `${folderAlias}.entity_type`,
              idRef: `${folderAlias}.entity_id`,
              tenant,
            },
            clientIds
          ),
      };
      // Built-in rules are not applied to folders: a client-portal subject's `own` has no folder meaning.
      applyReadScope(query, scope, { resourceType: 'document', builtinRules: [], adapter: folderAdapter });
    },
  };
}
