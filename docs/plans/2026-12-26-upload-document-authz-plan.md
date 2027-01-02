# Plan: require document-create permission on multipart ticket uploads

- Finding: `server/src/lib/api/controllers/ApiTicketController.ts#uploadDocument` (authz, high), from the review of PR #4323, merge `81cb71001aff`
- PSA ticket: alga-2026-0003765
- Code read at: `0e32eb5133` (equal to `origin/main` on 2026-12-26)
- Status: implemented on this branch. The design was written from reading code; the failing-first test in section 6 then reproduced the defect.

## 1. Defect confirmation and sibling audit

### The defect is real and still on main

`POST /api/v1/tickets/{id}/documents` runs `ApiTicketController.uploadDocument()` (`:1538`). Before it reads the body it checks:

1. `checkPermission(update)`, which is `ticket:update` (`:1544`).
2. `assertTicketMutationAllowed(..., 'update')`, the record-level check (`:229`).

It then calls `req.formData()` (`:1549`), `TicketService.uploadTicketDocument` (`TicketService.ts:1575`) and `attachDocument`. None of these checks a create permission. `attachDocument` checks only `document:update`, and only when `is_client_visible` is requested on a non-draft (`attachDocument.ts:170`).

A caller with `ticket:update` but neither `document:create` nor `ticket_attachment:create` can therefore store a file, create a `documents` row and link it to any ticket they may update. With `commentAttachmentDraft=true` the document is also client-visible, and the `document:update` check is skipped.

The shared rule (`packages/documents/src/lib/documentPermissions.ts`, `ticketDocumentGrants` and `canUploadDocument`) allows creation only with:

- `document:create`, or
- `ticket_attachment:create` and `ticket:update`, for a ticket target only.

The web action and the resumable upload sessions both use it through `assertDocumentUploadAllowed`.

### Nothing has fixed it since the merge

The handler changed after `81cb71001aff` (response projection, `is_client_visible`), but its permission gate did not. A search of open PRs found no competing fix.

### Sibling upload routes

| Route | Gate before the body is read | Same gap? |
| --- | --- | --- |
| `POST /api/v1/tickets/{id}/documents` | `ticket:update`, record | **Yes: this finding** |
| `POST /api/v1/projects/tasks/{taskId}/documents` | `document:create`, `project:update`, project record | No |
| `POST /api/v1/documents` (JSON: URL or base64) | `document:create`; entity `update` and record access are checked after the small JSON body is parsed and before the file is fetched | No |
| `POST /api/documents/uploads` (resumable) | Shared rule at create and again at complete | No |
| `POST /api/v1/assets/{id}/documents` | `asset:update`, `document:update`; links an existing document, no upload | No |
| `/api/v1/products/{id}/documents`, `/primary-image` | `service` and `document` permission; no upload | No |
| `POST /api/v1/contacts/{id}/avatar` | `contact:update`; scoped contact lookup in the service, after the body is read | No: entity image, governed by the entity permission |
| `POST /api/v1/users/{id}/avatar` | `user:update` | No: entity image |
| Accounting CSV and Xero CSV imports | `import` authorization / `accounting_integrations:exports_execute` | No: parsed as data |
| `POST /api/import/preview` | Permission checked in the action, after the body is read | No: not a document attachment |

There is no multipart project-level, asset or general document upload route under `/api/v1`. `ext-bundles/upload-proxy` stores extension bundles, not documents, and was not audited here.

## 2. Authorization mechanism

Keep one rule and let each caller supply how a permission is resolved.

- **Rule:** move the grant logic out of `documentPermissions.ts` into a small module that takes a permission resolver. Session callers keep using `checkMultiplePermissions`.
- **API resolver:** `hasApiContextPermission(context, resource, action, knex)`. For a service principal acting as a user, both identities must hold each permission.
- **Record access:** `assertTicketMutationAllowed` stays as it is. It passes `apiKeyId` to the kernel, so bundles assigned to the key still narrow which tickets it can reach.

**What "API-key scope" means here:** keys have no separate list of permission scopes. A key has its owner's role permissions, narrowed per record by bundles assigned to the key, and intersected with the principal when acting for a user. The two checks above cover all three.

**Why not call `canUploadDocument(user, { ticketId })` directly?** It resolves permissions for a single user. An API request acting for a user needs both identities checked.

**Why not check only `document:create`?** The `co_managed` product has no `document:create` permission. Its roles get `ticket_attachment:create` (`catalog.cjs:65-68`), so every upload there would fail.

**Order:** authenticate, `ticket:update` (403), create grant (403), ticket record (404/403), read body, validate file, store. Putting the create grant before the record lookup means a caller without it learns nothing about whether a ticket exists.

**Draft uploads:** `commentAttachmentDraft=true` gets the same gate, as in the web flow. `canWriteAttachmentTicket` in the service stays.

## 3. Implementation steps

1. **New `packages/documents/src/lib/ticketDocumentGrants.ts`**, with no auth or database imports:

   ```ts
   export type DocumentPermissionCheck = { resource: string; action: string };
   export type DocumentPermissionResolver =
     (checks: DocumentPermissionCheck[]) => Promise<boolean[]>;

   export async function resolveTicketDocumentGrants(
     resolve: DocumentPermissionResolver, action: 'read' | 'create',
   ): Promise<{ general: boolean; scoped: boolean }> {
     const [general, attachment, ticket] = await resolve([
       { resource: 'document', action },
       { resource: 'ticket_attachment', action },
       { resource: 'ticket', action: action === 'read' ? 'read' : 'update' },
     ]);
     return { general, scoped: attachment && ticket };
   }
   ```

   Add `./lib/ticketDocumentGrants` to the exports in `packages/documents/package.json`.
2. **`documentPermissions.ts`:** make the private `ticketDocumentGrants(user, action)` call the new function through `checkMultiplePermissions`. No behavior change for its callers.
3. **New `server/src/lib/api/services/documents/ticketDocumentCreateGate.ts`:** `assertCanCreateTicketDocument(context, knex)` resolves the grants with `hasApiContextPermission`. If neither grant holds, it throws `ForbiddenError('Permission denied: Cannot create documents')`, the message the other upload paths use.
4. **`ApiTicketController.uploadDocument`:** call the gate straight after `checkPermission`, before `extractIdFromPath` and `assertTicketMutationAllowed`. Move the existing `getConnection` line up to supply `knex`.
5. **OpenAPI:** state the create requirement in the route description (`workManagementV1.ts:1901`), then run `npm run generate:openapi`. Commit only the resulting artifact changes for this route.
6. **Tests:** section 6.

No migration, schema change or new permission.

## 4. Non-goals and follow-ups

Not in this change:

- Moving the web action's upload pipeline onto `attachDocument`.
- Changing default role grants.
- Changing ticket document read or download.

Other observations from the audit are tracked outside this repository.

## 5. Risks and compatibility

**Some working uploads will start returning 403.** That is the purpose of the fix, but one default role is affected:

| Product | Default roles with `ticket:update` but no create grant |
| --- | --- |
| `psa` | **Dispatcher** |
| `algadesk` | None |
| `co_managed` | None (all hold `ticket_attachment:create`) |

This comes from `server/migrations/utils/permissions/catalog.cjs`. Custom roles and edited default roles can be affected too.

- **Who notices:** API integrations whose key owner lacks a create grant, and mobile app users in the same position, because the app uploads through this route. The web app already refuses them.
- **Remedy for an administrator:** grant `document:create` to the role. It also allows creating documents elsewhere, folders and knowledge base articles. `ticket_attachment:create` is narrower but is not in the `psa` catalog.
- **Service principals acting as a user:** both identities need the same route to a grant. If one holds only `document:create` and the other only `ticket_attachment:create`, the upload is refused.
- **Cost:** up to three permission reads per upload, six when acting as a user. Small next to storing a file.
- **Rollback:** revert the commit; there is no data to undo.

Before release, count the active key owners affected with a read-only query per tenant: active `api_keys` whose owner's roles include `ticket:update` but neither create permission. The number is not known today.

## 6. Regression tests

### Behavioral test with real RBAC

New file: `server/src/test/unit/api/ticketDocumentUploadAuthz.db.test.ts`. It follows `documentAttachAssetAuthz.db.test.ts`: the real route, API-key authentication, permission rows and ticket lookup, on a migrated database. `attachDocument` is a spy, and each request spies on `formData`.

| # | Caller | Expected |
| --- | --- | --- |
| 1 | `ticket:read`, `ticket:update` | 403; body not read; `attachDocument` not called |
| 2 | As 1, with `commentAttachmentDraft=true` | 403; body not read |
| 3 | As 1, with an unknown ticket id | 403, same error as case 1 |
| 4 | As 1, plus `document:create` | 201; one attach |
| 5 | As 1, plus `ticket_attachment:create` | 201; one attach |
| 6 | `ticket:read`, `ticket_attachment:create` | 403 |
| 7 | `ticket:read`, `document:create` | 403: `ticket:update` is still required |
| 8 | As 4, but the record policy denies the ticket | 404; body not read |

Cases 4 and 5 are the negative controls: they show that the gate does not refuse everyone. Cases 6 to 8 guard the checks that already exist. The fixture must insert the `ticket_attachment` permission row if the test tenant's catalog lacks it.

### Unit tests

- **Rule:** all eight combinations for `resolveTicketDocumentGrants`, plus the read action mapping to `ticket:read`.
- **API gate, acting as a user:** refused when only the user or only the principal holds `document:create`; allowed when both do; refused when each holds a different grant.

### Existing suites to run

`ticketDocumentsUpload.contract`, `ticketDocumentUpload.service`, `ticketMutationAuthorization.behavior`, `restReadRedaction`, `documentActions.upload`, `documentUploadSessions.integration`, `projectTaskDocuments.integration`, `openApiArtifactReproducibility`, and the `packages/documents` tests.

### Failing-first proof

1. Add the behavioral test before any product change and run it from `server/`:
   `REQUIRE_DB=1 npx vitest run --config vitest.workspace-db.config.ts src/test/unit/api/ticketDocumentUploadAuthz.db.test.ts`, with the database variables pointing at a disposable test database, never the workspace `server` database.
2. Expect cases 1 and 2 to fail with 201 and case 3 with 404. Cases 4 to 8 should pass. If 1 and 2 do not fail, stop and re-examine the finding.
3. Apply the fix and expect all eight to pass.
4. Remove only the gate call and confirm that cases 1 to 3 fail again, then restore it.
5. For the review guide, repeat cases 1 and 4 with `curl` against the workspace app. Show the HTTP status and the `documents` row count before and after, with the key redacted.

## Decision

PSA Dispatchers lose REST and mobile ticket uploads unless granted a create permission. This is accepted, because the web app already refuses them. Mention it in the release notes.
