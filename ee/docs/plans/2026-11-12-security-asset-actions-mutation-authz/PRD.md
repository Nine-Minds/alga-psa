# PRD — Authorize every asset server-action mutation against client scope, action and linked-record policy

- Slug: `security-asset-actions-mutation-authz`
- Date: `2026-11-12`
- Status: Draft
- Verbatim source findings: `source-findings.md` (11 cards, 16 findings). Do not edit that file.

## Summary

The asset server actions (`packages/assets/src/actions/*`) enforce coarse RBAC (`asset:create|update|delete`, `settings:*`) and, in most places, a record-level *read* decision. They do not consistently evaluate the decision the operation actually needs: the **prospective** record for creates and moves (the client the asset is going to), the **action-specific** record decision (update/delete rather than read), the **linked record's** own policy (ticket, project, document), or the **principal type** (client principals reaching MSP-only administration). The REST controller (`ApiAssetController`) already does most of this correctly, so the same asset can be created, moved or deleted by an operator through a server action when the REST API would refuse them.

This project introduces one shared, action-aware record authorizer for asset writes and applies it to every server action that mutates (or discloses data derived from) assets, so server actions and REST share a single implementation.

## Problem

Findings, grouped by the invariant they violate (each is a judgment with evidence, not proof; see "How to work each finding"):

1. **Prospective / destination scope is never evaluated.** `createAsset`, `updateAsset`/`updateAssetRecord` (client move), `createMinimalAssetForLabelIntake`, `completeScannedAssetReservation` check coarse permission and (for update) the *stored* asset only. A user whose bundle limits asset create/update to client A can create an asset in client B or move an asset into B.
2. **Wrong action evaluated.** `assignAssetContact` evaluates read, not update. Delete paths (`deleteAsset`, `removeAssetAssociation`, `deleteMaintenanceSchedule`) historically evaluated read/update; asset-note and document mutations evaluate document *read* policy as the mutation decision (`authorizeAndRedactDocuments` hardcodes `action: 'read'`).
3. **Cross-resource links and side effects are not authorized.** `createAssetAssociation` links an asset to any ticket/project id without loading or authorizing it (and fires `ASSET_ASSIGNED`); `setOccurrenceTicketAssignee` rewrites `tickets.assigned_to` with only `asset:update`; `listMaintenanceOccurrences` joins and returns ticket fields with only asset read decisions.
4. **Missing coarse permission / principal type.** `getAssetSummaryMetrics` (and its API route) has no `asset:read` check and relies on a kernel whose RBAC evaluator is hard-wired `true`. Asset-numbering administration (`listAssetClientPrefixes`, `updateClientAssetPrefix`, tag audit, uniqueness activation) is reachable by client principals holding client-capable `settings` permissions, enumerating all clients and rewriting their prefixes.
5. **Aggregates ignore record policy.** `getMaintenanceAggregates.compliance_90d` reads every completed/skipped occurrence in the tenant.
6. **Ingestion identity confusion.** The inbound asset-upsert webhook action lets a sender-controlled `provider` plus `external_id` select native RMM mappings (the ingestion service resolves by provider + device id, ignoring `integrationId`), so a generic webhook credential can tombstone a real RMM asset.
7. **Association removal across entity types.** `removeDocumentFromAsset` historically deleted any document association by id.

Several of these may already be fixed on `main` (re-read 2026-11-12, commit `88c634d5b5`): see SCRATCHPAD.md. They stay in the plan as `verifyFirst` features so the implementer closes them with a regression test or evidence.

## Goals

- One shared asset write authorizer (create = prospective record; update/move = stored + projected record; delete/other = action-specific record decision), used by server actions and `ApiAssetController`.
- One action-aware document authorization primitive for note/document mutations.
- One cross-resource link authorizer for asset to ticket/project links and for maintenance actions that touch the linked ticket.
- Asset-numbering administration restricted to MSP principals with `system_settings` authority.
- Maintenance queue and every aggregate derived from one authorization-aware occurrence set, with ticket fields redacted per ticket policy.
- Inbound asset webhooks cannot address native RMM integration mappings.
- Every finding either fixed with a regression test that fails without the fix, or refuted with file:line evidence recorded in SCRATCHPAD.md.

## Non-goals

- Redesigning bundle/kernel semantics, adding new policy templates, or changing the policy-management UI.
- Audit logging, metrics, or feature flags for the new checks.
- Authorizing asset *reads* beyond the findings here (other read paths are covered elsewhere).
- Changing REST response shapes (REST must keep today's 403/404 behavior; only its implementation is shared).
- Reworking native RMM ingestion beyond namespacing the inbound-webhook source identity.

## Users and primary flows

- MSP technicians restricted by authorization bundles to a subset of clients/teams (the affected population): create, edit, move, delete, assign, link, annotate assets; work the maintenance queue.
- MSP admins: asset-numbering settings, tag audit.
- Client-portal principals: must never reach MSP-only administration or other clients' asset data.
- Webhook/integration senders: generic inbound asset upsert.
Legitimate, unrestricted users (no bundle narrowing, full RBAC) must see no behavior change.

## Shared mechanism

### Prospective and transition authorization

Add to `@alga-psa/authorization` (`assetReadAuthorization.ts`, re-exported by `packages/assets/src/lib/assetReadAuthorization.ts`):

- `authorizeAssetCreate(context, { clientId, ...relationships })`: evaluates the kernel for `asset:create` against a record carrying the requested client (parity with `ApiAssetController.create`, which passes `{ clientId }`). Extend `AssetAuthorizationAction` with `create`.
- `authorizeAssetTransition(context, { current, proposed }, action)`: evaluates the stored record and `{ ...current, ...proposed }` (retaining assigned users/teams so relationship templates apply to the destination). Same shape as `ApiAssetController.authorizeRecord`.
- Keep read-visibility composition (`isAssetActionAllowed`) so an unreadable asset is indistinguishable from a missing one.

Wire-in: `createAssetInTransaction`/`createAssetRecord` gain an optional `authorize` hook (like `AssetWriteHooks` on update) that runs in the write transaction after validation and before any insert; `updateAsset`'s hook evaluates stored + projected record (the projected record must be derived from the merged payload, before dependent side effects such as `removeAssetFromAnyGroup`, assignee clearing, billing-profile clearing). Sessionless callers (Hudu sync, migration appliers, service-request destination, custody receive) omit the hook and are unchanged. `ApiAssetController` is refactored to call the same functions.

### Action-aware document authorization

`shared/lib/documentAuthorization.ts` hardcodes `action: 'read'` in its kernel request. Parameterize the action (default `read`, so all existing callers are unchanged) and add a mutation form that requires read visibility and then the requested `create|update|delete` decision, evaluated in the caller's transaction. Bundle rules match the exact action (`bundleProvider.ts`), so a `document:update`/`document:delete` restriction becomes effective.

### Cross-resource link authorization

One helper that, given asset id, entity type (`ticket` | `project`), entity id and an action, resolves both tenant-scoped records in the caller's transaction and returns a concealed allow/deny: ticket via `authorizeTicketRecordAccess` (`@alga-psa/authorization`), project via a project decision that the assets package can reach without a package cycle (the project decider currently lives in `packages/projects`; move it down into `@alga-psa/authorization` or inject from the composition layer; record the choice). Used by `createAssetAssociation`, `removeAssetAssociation`, `setOccurrenceTicketAssignee` and `createOccurrenceTicket`. The minimum action to link is a product decision (recommended: `update` on the linked record; `read` is the floor); verify existing ticket-side flows before choosing.

## Per-area fix approach

### Asset create, update and delete

- `createAsset`: prospective create authorization via the hook (F005, F017, F020).
- `updateAsset` / `updateAssetRecord`: stored + projected authorization before side effects (F001, F006); `bulkUpdateAssets` inherits it; ensure runtime payload cannot carry `client_id` through the bulk path.
- Delete paths: confirm `delete` action on `deleteAsset`, `bulkDeleteAssets`, `removeAssetAssociation`, `deleteMaintenanceSchedule` (F014, F025, F026; likely already fixed, verifyFirst).

### Asset numbering and label intake

- Restrict the whole admin group to MSP principals with `system_settings:read/update` (F002). Reject client principals before enumerating or writing.
- Label-first creation, scanned-reservation completion and every reservation preview/reserve/release/lookup evaluate prospective create for the reservation's client in the transaction (F003, F021). Client for scan-resume comes from the locked reservation row.

### Notes and documents

- Note mutations use the action-aware document primitive (F007); `deleteAssetNote` audited for coarse + record + document authority in one transaction (F008, verifyFirst: main appears to check asset delete + document permissions already; decide update vs delete mapping for unlink).
- Attaching an existing document requires asset update and document update decisions, with read visibility for both records.
- `removeDocumentFromAsset`: entity_type asset only, asset resolved, delete decision, action-aware document check (F013, verifyFirst).

### Links, assignment and summary

- `assignAssetContact`: `isAssetActionAllowed(..., 'update')` in the transaction (F004).
- `createAssetAssociation`: cross-resource link authorizer before insert and before `ASSET_ASSIGNED` (F009, F023).
- `getAssetSummaryMetrics`: coarse `asset:read` first, then record read; route uses the canonical guard (F010).

### Maintenance queue and aggregates

- Extract an authorization-aware occurrence set; derive queue and all aggregates from it (F011, F022).
- Redact ticket fields per ticket:read record decision, keep the occurrence (F015).
- `setOccurrenceTicketAssignee`: `ticket:update`, ticket record update decision, eligible active internal assignee, canonical ticket assignment path (F016); `createOccurrenceTicket` ticket authorization (F024, adjacent, verifyFirst).

### Inbound asset webhook

- Make source identity (namespace) an explicit key distinct from the display provider; the webhook slug is the namespace for inbound mappings; tombstone/update resolve only within it; no cross-namespace any-realm fallback (F012). Native ingestion paths keep behavior.

## Ordering and risk notes

1. Land the shared authorizers (F017, F019, F023 and hooks F020) first with unit tests; they are additive.
2. Then apply per area; each area is independently shippable.
3. Risk: legitimate flows that rely on the current laxness. Examples: technicians who attach assets from the ticket page without ticket update rights (decide the link minimum action); importers/migration appliers that create assets without a user (hook-free path must remain); label-intake users scoped to specific clients; client-portal users reading summary metrics (they require `asset:read`; keep read allowed for them where RBAC grants it).
4. No schema migration is expected. F012 may need a mapping-key convention change; if existing inbound-webhook mapping rows were written under the sender provider, include a data-compatible lookup for the old key or a migration (Citus-safe: see citus-migration-gotchas) and record the decision.
5. Ticket assignment via the canonical path emits events and activity; confirm no double-notification with existing maintenance UX.
6. Concealment: record-denied responses stay indistinguishable from not-found where they were already.

## How to work each finding

Every finding in `source-findings.md` is a judgment with evidence, not proof, and was written against an earlier merge commit. For each feature in `features.json`: confirm by reading the code on current `main` and tracing the data flow; if real, fix and add a regression test that fails without the fix; if not real (or already fixed), record why with a file:line fact in SCRATCHPAD.md and leave the closing test in place. `verifyFirst: true` marks findings that appear already fixed or partly fixed on `main`; they are never dropped, only closed with evidence.

## Standards

Follow `docs/AI_coding_standards.md`. Reuse existing helpers (`isAssetActionAllowed`, `authorizeTicketRecordAccess`, `isMspPrincipalUserType`, `hasMspPermission`/system_settings checks, `tenantDb`/`tenantScopedTable` facades) rather than adding near-duplicates. Do not hardcode currencies or show raw IDs in any UI touched. Tests: prefer DB-backed integration tests that execute against the migrated schema with the real authorization kernel and bundle rules; mock-only tests do not count for query behavior.

## Acceptance criteria (Definition of Done)

- For each of the 16 source findings (features F001-F016): fixed with a behavioral regression test that fails without the fix, or refuted with pinned code evidence in SCRATCHPAD.md.
- Server actions and REST use the same asset create/transition authorizer; REST behavior unchanged.
- A bundle-restricted operator cannot create, move, assign, link, annotate or delete outside what the matching action policy permits, via any server action or the REST routes that call them.
- Client principals cannot reach asset-numbering administration.
- Maintenance aggregates, including `compliance_90d`, equal values derived from the caller-visible occurrence set; ticket fields are redacted for unreadable tickets.
- The inbound asset webhook cannot retire or modify assets mapped by a native RMM integration.
- `tests.json` entries T001-T016 implemented and passing; `features.json` flags flipped as shipped.

## Open questions

- Minimum action on a ticket/project to link an asset (update vs read)?
- Unlink of an asset note: asset update or asset delete authority?
- Where does the project authorization decider live so assets can use it without a package cycle?
- Do existing inbound-webhook asset mappings exist under sender-provider keys that need a compatibility read or migration?

## Source cards

| Card id | Original title | Original PR |
|---|---|---|
| 057edd32-447e-525d-9124-b6543346192b | Security: tenant-scoping in updateAssetRecord | #4300 |
| d4ba3489-f81f-50ed-897f-818abce2b477 | Security: authz in updateClientAssetPrefix | #4250 |
| 50024804-c848-5b3c-8fe5-f1f491a01694 | Security: authz in createMinimalAssetForLabelIntake | #4210 |
| b84687d3-478a-5214-9a53-68ef37f95bef | Security: authz in assignAssetContact | #4098 |
| 43805c5b-6ddc-5f39-a767-674ccf115d65 | Security: 2 findings in assetActions.ts (createAsset, updateAsset) | #4173 |
| 51a9dd41-724f-54f3-85fe-97e045b2b22f | Security: authz in authorizedLinkedDocument | #4099 |
| f62ae476-48a9-57b8-a651-1d5ec57b387d | Security: authz in deleteAssetNote | #4123 |
| 1c3fb645-8571-5227-95dd-7704a126ba16 | Security: 3 findings in assetActions.ts (createAssetAssociation, getAssetSummaryMetrics, getMaintenanceAggregates) | #4199 |
| 078227f5-049d-5a75-8e56-a4454eed5b4f | Security: authz in upsertAssetByExternalIdAction | #4215 |
| 12bb6138-64b3-5bf4-88be-b0ec4d6fd448 | Security: authz in removeDocumentFromAsset | #4200 |
| 3b31e712-5983-5b1d-8c87-5c7738d8ed8d | Security: 3 findings in assetActions.ts (deleteAsset, listMaintenanceOccurrences, setOccurrenceTicketAssignee) | #3864 |
