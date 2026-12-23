import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { productionSourceFiles } from '../../../../scripts/lib/production-source-files.mjs';

/**
 * Coverage ledger for every `contacts` write path. Each writer either publishes
 * CONTACT_CREATED / CONTACT_UPDATED / CONTACT_ARCHIVED (the marker proves it) or is listed as
 * intentionally silent with the reason. A new writer in neither list fails the completeness test.
 */
const root = path.resolve(__dirname, '../../../..');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');

const PUBLISHED_WRITERS: Record<string, string> = {
  'packages/clients/src/actions/contact-actions/contactActions.tsx': 'queueContactUpdated',
  'packages/clients/src/lib/recordsImport/contactRowImporter.ts': 'queueContactUpdated',
  'shared/models/contactCreateCommand.ts': 'queueContactCreated',
  'packages/clients/src/actions/inboundActions.ts': 'queueContactUpdated',
  'packages/clients/src/actions/clientActions.ts': 'trackContactUpdates',
  'packages/onboarding/src/actions/onboarding-actions/onboardingActions.ts': 'trackContactUpdates',
  'packages/portal-shared/src/actions/portalInvitationActions.ts': 'queueContactCreated',
  'packages/tickets/src/actions/ticketImportActions.ts': 'queueContactCreated',
  'packages/marketing/src/lib/capture.ts': 'queueContactUpdated',
  'packages/client-portal/src/actions/client-portal-actions/clientUserActions.ts': 'trackContactUpdates',
  'server/src/lib/api/services/ContactService.ts': 'CONTACT_UPDATED',
  'server/src/lib/api/services/ClientService.ts': 'CONTACT_ARCHIVED',
  'shared/workflow/actions/emailWorkflowActions.ts': 'CONTACT_CREATED',
  'shared/workflow/runtime/actions/businessOperations/contacts.ts': 'CONTACT_UPDATED',
  'shared/workflow/runtime/actions/businessOperations/clients.ts': 'CONTACT_ARCHIVED',
  'ee/server/src/lib/integrations/entra/sync/contactLifecycleTransitions.ts': 'trackContactUpdates',
  'ee/server/src/lib/integrations/entra/sync/contactReconciler.ts': 'trackContactUpdates',
  'ee/server/src/lib/integrations/entra/sync/contactTransferCommand.ts': 'trackContactUpdates',
  'ee/server/src/lib/integrations/entra/sync/disableHandler.ts': 'trackContactUpdates',
  'ee/server/src/lib/integrations/hudu/contactSyncCore.ts': 'queueContactCreated',
  'ee/packages/threecx/src/lib/contacts.ts': 'trackContactUpdates',
};

const SILENT_WRITERS: Record<string, string> = {
  'shared/services/emailService.ts': 'not called by any production path (test-only helper); the inbound-email path publishes through emailWorkflowActions',
  'ee/temporal-workflows/src/activities/customer-tracking-activities.ts': 'tenant provisioning creates the first contact of a brand-new tenant; no webhook subscription can exist yet',
  'ee/temporal-workflows/src/activities/tenant-deletion-activities.ts': 'tenant deletion removes every row of the tenant, including its webhooks',
  'ee/temporal-workflows/src/db/co-managed-provisioning-operations.ts': 'co-managed provisioning creates the first contact of a brand-new customer tenant; no webhook subscription can exist yet',
  'ee/temporal-workflows/src/db/co-managed-provisioning-cleanup.ts': 'abandoned co-managed provisioning removes every row of the never-activated customer tenant, including its webhooks',
  'packages/clients/src/actions/contact-actions/contactNoteActions.ts': 'only sets notes_document_id (internal document link), not a contact attribute exposed by the webhook contract',
  'packages/documents/src/actions/documentActions.ts': 'clears notes_document_id when the notes document is deleted (internal link)',
  'packages/client-portal/src/actions/client-portal-actions/visibilityGroupActions.ts': 'portal_visibility_group_id is portal access configuration, not a contact attribute',
  'packages/clients/src/actions/contactGroupActions.ts': 'only sets portal_visibility_group_id (contact group membership), not a contact attribute exposed by the webhook contract',
  'packages/core/src/config/deletion/contactGroupCleanup.ts': 'clears portal_visibility_group_id when its contact group is deleted (configuration cleanup)',
  'packages/db/src/lib/clientPortalAdminFlag.ts': 'is_client_admin mirrors the client portal Admin role (portal access configuration, derived from user_roles); the role write it runs alongside is what publishes contact.updated',
  'packages/clients/src/actions/inboundTicketDestinationActions.ts': 'inbound_ticket_defaults_id is email-routing configuration, not a contact attribute',
  'packages/integrations/src/actions/email-actions/inboundTicketDefaultsActions.ts': 'detaches routing defaults from contacts when a defaults row is deleted (configuration cleanup)',
  'packages/marketing/src/lib/sequences.ts': 'read-only lookup of the contact (update targets marketing_sequence_enrollments)',
  'packages/co-managed/src/requesterTaskConversation.ts': 'read-only FOR SHARE lookup of the authoring contact (insert targets project_task_comments)',
};

const WRITE_VERB = /\.(insert|update|del|delete|upsert)\(/;
const MODEL_WRITE = /ContactModel\.(createContact|updateContact)\(/;

const SCANNED_ROOTS = ['packages', 'server/src', 'shared', 'ee/server/src', 'ee/packages', 'ee/temporal-workflows/src'];
const scannedFiles = () =>
  productionSourceFiles(root, SCANNED_ROOTS).filter((file: string) => !/(^|\/)(migrations|seeds)\//.test(file));

function writersOfContacts(): string[] {
  const writers: string[] = [];
  for (const file of scannedFiles()) {
    const lines = read(file).split('\n');
    const writes = lines.some(
      (line, i) =>
        MODEL_WRITE.test(line) ||
        (/['"]contacts['"]/.test(line) && WRITE_VERB.test(lines.slice(i, i + 9).join(' ')))
    );
    if (writes) writers.push(file);
  }
  return writers.sort();
}

const INSERT_VERB = /\.insert\(/;
const MODEL_CREATE = /ContactModel\.createContact\(/;

/** Does this source insert into `contacts`? The same scanner as above, restricted to inserts and `ContactModel.createContact`. */
function insertsContacts(source: string): boolean {
  const lines = source.split('\n');
  return lines.some((line, i) => {
    if (MODEL_CREATE.test(line)) return true;
    if (!/['"]contacts['"]/.test(line)) return false;
    // The statement that names the table, up to its terminating `;` (so a later insert into another table does not count).
    const end = lines.findIndex((l, j) => j >= i && j < i + 12 && /;\s*$/.test(l));
    return INSERT_VERB.test(lines.slice(i, end === -1 ? i + 9 : end + 1).join(' '));
  });
}

function insertersOfContacts(): string[] {
  return scannedFiles().filter((file: string) => insertsContacts(read(file))).sort();
}

/**
 * Actor-initiated create paths: each runs `createContactAs` / `findOrCreateContactAs` (RBAC, record-create scope,
 * scope-projected duplicate check, insert, `contact.created`) and never inserts contacts itself.
 */
const ACTOR_CREATE_PATHS: Record<string, { call: string; min: number }> = {
  'packages/clients/src/actions/contact-actions/contactActions.tsx': { call: 'createContactAs(trx', min: 2 },
  // Background CSV import: the actor is the user who started it, loaded again by the worker for every batch.
  'packages/clients/src/lib/recordsImport/contactRowImporter.ts': { call: 'createContactAs(trx', min: 1 },
  'packages/clients/src/actions/queryActions.ts': { call: 'findOrCreateContactAs(trx', min: 1 },
  'packages/integrations/src/actions/clientLookupActions.ts': { call: 'findOrCreateContactAs(trx', min: 1 },
  'server/src/lib/api/services/ContactService.ts': { call: 'createContactAs(', min: 1 },
  'packages/tickets/src/actions/ticketImportActions.ts': { call: 'createContactAs(', min: 1 },
  'shared/workflow/runtime/actions/businessOperations/contacts.ts': { call: 'createContactAs(', min: 2 },
  // Operator completion of a pending 3CX contact: the admin's `withAuth` user (telephonyActions) is the actor.
  'ee/packages/threecx/src/lib/pendingContact.ts': { call: 'createContactAs(trx', min: 1 },
  // Workflow action `create_or_find_contact`: the run actor (workflow publisher/author, resolveRunContext) is the actor.
  'shared/workflow/runtime/actions/registerEmailWorkflowActions.ts': { call: 'findOrCreateContactAs(', min: 1 },
  // Operator "resolve as new": the route's signed-in user (`requireEntraAccess('update')`) is the actor.
  'ee/server/src/lib/integrations/entra/reconciliationQueueService.ts': { call: 'createContactAs(trx', min: 1 },
  // Interactive migration run: `ApplierContext.actorUserId` is the user who started it (`migrationActions`).
  'packages/jobs/src/lib/migrations/apply/entityAppliers.ts': { call: 'createContactAs(trx', min: 1 },
};

/**
 * System writers that insert contacts directly: no user actor, so no actor-scoped command to run. Each entry
 * needs its reason; a file that inserts contacts and is not here, not an actor path, not the command and not
 * the model owner fails the completeness test.
 */
// Not listed, because the scanner cannot see it (the table name is a variable): server/src/lib/migrations/appliers/
// quietCoreApplier.ts inserts contacts for the AMP workspace import with paused dispatch. Its only caller is
// AmpWorkspaceImportService (server/scripts/import-amp-workspace.ts), whose actor is a generated inactive, role-less
// user in a brand-new suspended tenant: no real user, so it stays a system writer.
const DIRECT_INSERT_ALLOWLIST: Record<string, string> = {
  'shared/workflow/actions/emailWorkflowActions.ts': 'inbound email creates the sender contact. Only caller: `createContactForInboundSender` from shared/services/email/processInboundEmailInApp.ts (inbound email processor, driven by the mail provider); the sender is an external address, not a user, so there is no actor to scope. The former `createOrFindContact` direct insert, whose only caller was the `create_or_find_contact` workflow action, is removed: that action now runs findOrCreateContactAs as the run actor',
  'packages/clients/src/actions/inboundActions.ts': 'inbound webhook contact upsert. Called only by the dispatcher `dispatchInboundWebhookHandler` (server/src/lib/inboundWebhooks/dispatcher.ts) through the registry populated by server/src/lib/inboundWebhooks/actions/bootstrap.ts; the request is authenticated by `verifyInboundWebhookAuth` (webhook slug and secret) and its ctx is { tenant, webhookSlug, deliveryId, headers, rawBody, idempotencyKey } with no user — an external system, not a user, is the writer',
  'packages/marketing/src/lib/capture.ts': 'public capture-form submission. Called only by the capture route server/src/app/api/marketing/capture/[tenant]/[slug]/route.ts via `submitCaptureInternal`; anonymous visitor, no user actor; find-or-create of the submitter in one transaction',
  'ee/server/src/lib/integrations/entra/sync/contactReconciler.ts': 'Entra sync reconciliation. Called by the sync engine ee/server/src/lib/integrations/entra/sync/syncEngine.ts (background sync job), which never calls `resolveEntraQueueToNewContact`; no user actor. The operator resolve-new path is a separate, routed writer (reconciliationQueueService.ts)',
  'ee/server/src/lib/integrations/entra/sync/contactTransferCommand.ts': 'Entra cross-client transfer command (F025). Called by the background directory sync transition reconciler (`reconcilePlannedDirectoryTransfersWithDb` / `syncEngine.ts` / `entra-sync-activities.ts`); no user actor. Creates destination client contact inside one atomic transfer transaction and publishes `queueContactCreated` / `trackContactUpdates` itself',
  'ee/packages/threecx/src/lib/contacts.ts': '3CX CRM create-contact. Only remaining inserter is `createContactFromThreecx` via `createContactRecord`, called by `handleThreecxCreateContact` in ee/packages/threecx/src/lib/routes/contactsHandler.ts after `authenticateThreecxRequest` (tenant slug and 3CX credential); the client is matched from the 3CX company name, no user session, so no actor. The operator completion `completeThreecxPendingContact` (a signed-in admin via packages/integrations/src/actions/integrations/telephonyActions.ts) lives in pendingContact.ts and runs createContactAs',
  'ee/temporal-workflows/src/activities/customer-tracking-activities.ts': 'tenant provisioning creates the first contact of a brand-new tenant. Called by `createCustomerContactActivity` from ee/temporal-workflows/src/workflows/shared/tenant-creation-steps.ts (Temporal tenant-creation workflow); no actor, no scope exists yet',
  'ee/temporal-workflows/src/db/co-managed-provisioning-operations.ts': 'co-managed provisioning creates the first contact of a brand-new customer tenant. Called by `bootstrapCoManagedWorkspace` from ee/temporal-workflows/src/activities/co-managed-provisioning-activities.ts (Temporal activity); no actor',
  'ee/server/src/lib/integrations/hudu/contactSyncCore.ts': 'Hudu person pull create. `syncHuduClientContactsCore` is session-free (see its file header) so it can run from either the manual per-client action (huduContactSyncActions.ts, actorUserId = the signed-in user) or the unattended daily tenant sync (runHuduTenantSync in tenantSync.ts, actorUserId = resolveTenantAuditUserId when no caller supplies one); createContactAs needs a full RBAC actor object the background run never has, so this path inserts via ContactModel.createContact directly and publishes queueContactCreated / trackContactUpdates itself, attributed to whichever actor id it was given',
  'shared/services/emailService.ts': 'not called by any production path (test-only helper `createEmailService`); inbound email goes through emailWorkflowActions',
  'packages/portal-shared/src/actions/portalInvitationActions.ts': '`createClientPortalUser` (called from packages/client-portal portalInvitationActions and server UserManagement) creates a portal user and its contact, gated by `user:create` on the own client, which the seat does not hold; deliberately not moved onto the command',
};

describe('contacts writer classification', () => {
  const writers = writersOfContacts();
  const modelOwner = 'shared/models/contactModel.ts';

  it('finds the known writers (guards the scanner itself)', () => {
    expect(writers).toContain('packages/clients/src/actions/contact-actions/contactActions.tsx');
    expect(writers).toContain('ee/server/src/lib/integrations/entra/sync/contactReconciler.ts');
  });

  it('every writer is classified as published or intentionally silent', () => {
    const unclassified = writers.filter(
      (file) => file !== modelOwner && !(file in PUBLISHED_WRITERS) && !(file in SILENT_WRITERS)
    );
    expect(unclassified).toEqual([]);
  });

  it.each(Object.entries(PUBLISHED_WRITERS))('%s publishes (%s)', (file, marker) => {
    expect(read(file)).toContain(marker);
  });

  it.each(Object.entries(SILENT_WRITERS))('%s is silent: %s', (_file, reason) => {
    expect(reason.length).toBeGreaterThan(20);
  });

  it('addContact, createClientContact and the CSV import create through the create command, which publishes contact.created after commit', () => {
    const src = read('packages/clients/src/actions/contact-actions/contactActions.tsx');
    expect(src.match(/createContactAs\(trx/g)).toHaveLength(2);
    expect(read('packages/clients/src/lib/recordsImport/contactRowImporter.ts')).not.toMatch(/ContactModel\.createContact\(/);
    expect(src).not.toMatch(/ContactModel\.createContact\(/);
    expect(read('shared/models/contactCreateCommand.ts')).toContain('queueContactCreated(trx');
  });

  describe('actor-initiated creates reach the one command and never insert directly', () => {
    it.each(Object.entries(ACTOR_CREATE_PATHS))('%s calls the command', (file, { call, min }) => {
      const src = read(file);
      expect(src.split(call).length - 1).toBeGreaterThanOrEqual(min);
    });

    it.each(Object.keys(ACTOR_CREATE_PATHS))('%s does not insert contacts directly', (file) => {
      const src = read(file);
      expect(src).not.toMatch(/ContactModel\.createContact\(/);
      expect(insertsContacts(src)).toBe(false);
    });

    it('the command publishes contact.created and is the only caller of ContactModel.createContact among actor paths', () => {
      expect(read('shared/models/contactCreateCommand.ts')).toContain('queueContactCreated(trx');
      expect(insertsContacts(read('shared/models/contactCreateCommand.ts'))).toBe(true);
    });
  });

  describe('direct contact inserts', () => {
    const inserters = insertersOfContacts();
    const modelOwner = 'shared/models/contactModel.ts';
    const command = 'shared/models/contactCreateCommand.ts';

    it('finds known system inserters (guards the scanner itself)', () => {
      expect(inserters).toContain('shared/workflow/actions/emailWorkflowActions.ts');
      expect(inserters).toContain('ee/packages/threecx/src/lib/contacts.ts');
      expect(inserters).toContain(command);
      expect(insertsContacts("await ContactModel.createContact(input, tenant, trx);")).toBe(true);
      expect(insertsContacts("await trx('other').insert({});\nconst x = await db.table('contacts').first();\n")).toBe(false);
    });

    it('every file that inserts contacts is the command, the model owner, or on the direct-insert allowlist', () => {
      const unlisted = inserters.filter(
        (file) => file !== command && file !== modelOwner && !(file in DIRECT_INSERT_ALLOWLIST)
      );
      expect(unlisted).toEqual([]);
    });

    it('no actor create path is on the allowlist', () => {
      expect(Object.keys(ACTOR_CREATE_PATHS).filter((file) => file in DIRECT_INSERT_ALLOWLIST)).toEqual([]);
    });

    it.each(Object.entries(DIRECT_INSERT_ALLOWLIST))('%s still inserts contacts (%s)', (file, reason) => {
      expect(reason.length).toBeGreaterThan(20);
      expect(insertsContacts(read(file))).toBe(true);
    });
  });

  it('client merge re-parents contacts through contact.updated', () => {
    expect(read('packages/clients/src/lib/clientMergeEngine.ts')).toContain("['client_id']");
  });
});
