# PRD — Enforce co-managed field redactions on shared tickets, projects and conversations

- Slug: `security-co-managed-shared-work-redaction`
- Date: `2026-11-12`
- Status: Draft
- Standards: `docs/AI_coding_standards.md`
- Verbatim source findings: `source-findings.md` (lossless; do not edit)

## Summary

Nine security-review findings against the co-managed shared-work surface share one root cause: a customer (or the home
tenant's bundle policy) names fields in `redacted_fields`, and several readers/receipts/notifications either match those names
against an incomplete alias list, ignore them entirely, use the wrong action's redaction set, or re-read the value directly
from a table after the redacted projection was built. Each one lets an MSP technician, a customer assignee or a portal
requester recover a value the effective policy denies. Two further findings are adjacent authorization gaps in the same files
(requester project/task visibility, and a permission check made outside its mutation transaction).

This plan fixes all nine with one mechanism: a single effective-policy projection that every shared-work screen, receipt and
notification routes its output through, instead of each reader hand-building alias lists.

## Problem

Findings (each is a judgment with evidence; see `source-findings.md`):

1. Project column masks omit the joined source columns (`clients.client_name`, `contacts.full_name`, `statuses.name`), so a
   `projects`-family redaction naming the qualified source leaves the value visible in the masked project loader and Smart Search.
2. The shared project screen reader returns phase and task identifiers, WBS codes, order keys and timestamps regardless of the
   effective redactions, and does not drop phase rows when the `project_phases` resource is hidden.
3. Task-assignment receipts (fresh and replayed) return the assignee display name without applying the acting technician's
   redactions.
4. Requester conversation actions authorize a project with only client, inactivity and `show_tasks`, bypassing the portal's
   contact-scoped project visibility and visible-status predicates.
5. `loadCoManagedHomeFacts` evaluates read and update but keeps only the read redaction set, so an update-only redaction is
   discarded before shared-ticket edits.
6. Customer hand-back notifications drop the recipient's ticket redactions: the authorization boundary collapses the decision
   to a boolean and the customer recipient is emitted with an empty (unrestricted) projection.
7. The shared-ticket screen reads `tenants.client_name` directly after the redacted summary and returns it as `customerName`.
8. Conversation author attribution projects `actor_organization_name` (the customer tenant name) and the author-redaction
   source list omits the organization-name aliases.
9. `replaceCoManagedSlaPriorityMappings` authorizes the sponsor and the `co_management:manage` permission outside the mutation
   transaction, then writes without rechecking, so a revocation race lets a revoked user change policy.

## Goals

- One canonical, descriptor-driven source of truth for "which redaction names hide which output field", from which both the
  SQL masks and the in-memory matcher aliases are generated (finding 1) and which projection helpers consume (findings 2, 3, 7, 8).
- Redaction sets are action-specific end to end: read and update sets are kept separate and each command uses the matching set
  (finding 5).
- Every notification recipient, customer and sponsor alike, carries a current projection; an evaluated recipient never falls
  back to an unrestricted empty projection (finding 6).
- Requester access uses one canonical requester-visible-task relation for both batch listing and single-task admission (finding 4).
- The SLA mapping mutation authorizes and writes inside one transaction with identity, relationship and permission rows retained
  (finding 9).
- Each finding closes with a regression test that fails without the fix, or is refuted with file:line evidence.

## Non-goals

- Changing what the customer-side policy editor lets an administrator enter (`replaceCoManagedRedactedFields` stays free-form;
  the readers must be robust to it).
- Redesigning the authorization kernel or bundle provider.
- New UI. Screens only consume already-projected values (null/omitted fields).
- Production-readiness extras (metrics, audit logging, feature flags).

## Users and Primary Flows

- MSP technician on a shared ticket/project: opens the shared ticket screen, conversation, project screen, assigns a task,
  edits a ticket, saves SLA mappings. Must never see a value the effective policy redacts.
- Customer assignee: receives a hand-back email/in-app notice; sees only fields their own ticket-read policy allows.
- Portal requester (customer contact): lists shared task ids and comments on a task; sees only projects and tasks the ordinary
  portal would show them.
- MSP administrator: manages SLA priority mappings; revoking their role takes effect for in-flight saves.

## Design: the shared mechanism

### 1. Canonical field descriptors (findings 1, 2, 7, 8)

Introduce a small registry in `packages/co-managed` (extending `sharedWorkProjection.ts` / `projectFieldMask.ts`) of
projected-field descriptors:

```
descriptor = { field, sources: [concrete table.column ...], dependsOn: [other descriptors], resource?: [...] }
```

- Matcher aliases (`[column, values.column, table.column, ...sources]`) are generated from the descriptor; no hand-built
  `[field, values.field, project_tasks.field]` lists (this also retires the `LEVERAGE: pattern co-managed-alias-lists` markers).
- SQL masking (`CASE WHEN FALSE ... END`, `NULL::type`) is generated from the same descriptor, so `CO_MANAGED_PROJECT_COLUMNS`,
  `CO_MANAGED_TASK_COLUMNS` and the projects model / Smart Search loaders cannot drift.
- Descriptors list every concrete source column (for example `clients.client_name`, `contacts.full_name`, `statuses.name`,
  `users.first_name`/`last_name`, `priorities.priority_name`), the organization name (`tenants.client_name`, `client_name`,
  `organizationName`, ...) and the project-family structural fields (`phase_id`, `wbs_code`, `order_key`, `created_at`,
  `updated_at`).
- A generic row projector, `projectCoManagedRow(redactedFields, descriptors, row)`, nulls (or omits, per descriptor) hidden
  fields and drops the row when a resource or required identifier is hidden. `maskCoManagedSnapshot` becomes a thin special case.

### 2. Action-specific effective redactions (finding 5)

`loadCoManagedHomeFacts` returns `{ facts, readRedactedFields, updateRedactedFields }` (update set computed only when read is
allowed). `withCoManagedSharedPrincipal` exposes both on the context and sets `redactedFields` to the set matching the requested
action unioned with the relationship's `redacted_fields`. Commands that need both (ticket edit already nests read inside
update) use the union of redactions, i.e. the intersection of allowed fields, explicitly. `withCoManagedCustomerWork` already takes
`decision.redactedFields` for the requested action and is the reference behavior.

### 3. Recipient projection travels with the recipient (finding 6)

`authorizeTicketRecordAccess` (in `@alga-psa/authorization`) keeps its throwing contract for existing callers and gains a sibling
(or an optional return shape) that returns the authorization decision including `redactedFields`.
`customerRecipientPermitted` returns `{ permitted, redactedFields }`; `pendingRouting` puts a `redactedFields` projection on
every `DeliveryRecipient` it emits and fails closed (skips the delivery) when a recipient was evaluated but its redactions
are unavailable. `deliverRoutingRow` renders title, number, actor name and organization only through
`projectCoManagedNotificationSnapshot`.

### 4. Requester-visible-task relation (finding 4)

One transaction-scoped helper builds the requester-visible project/task relation: resolve the portal visibility context
for the authenticated contact (`getClientContactVisibilityContext`), apply `applyProjectVisibilityFilter` to `projects`, require the
project's `client_portal_config.show_tasks`, and apply the same visible-status predicate (`project_status_mappings.is_visible`)
that `getClientProjectTasks` uses. `listRequesterSharedTaskIds` and `withRequesterTaskPrincipal` both consume it, before taking
the existing row locks. A hidden project or task returns the ordinary opaque denial.

### 5. Authorize inside the mutation transaction (finding 9)

`replaceCoManagedSlaPriorityMappings` opens one transaction, runs the sponsor-context check (relationship, sponsor tenant, policy
read) and `hasCoManagedLocalPermission(trx, actor, 'co_management', 'manage', true)` inside it (locks retained until commit),
then lifecycle admission, validation and the delete/insert. The read-only screen function keeps its current shape.

## Per-area fix approach

| Finding | Area | Approach |
| --- | --- | --- |
| 1 | `projectFieldMask.ts`, projects model, Smart Search | Descriptors list every concrete source; generate SQL masks and aliases from them; list and Smart Search behavioral tests. |
| 2 | `projectScreenRead.ts` | Project every project, phase, status and task field through the effective policy via `coManagedProjectFamilyMask`, `coManagedColumnHidden`, `coManagedHiddenColumns`; drop rows on hidden resource/identifier, null other hidden values. |
| 3 | `projectTaskAssignments.ts`, `sharedWorkAssignees.ts` | Mask `assigneeName` through the canonical assignee-name masker for fresh and replayed receipts; keep candidate eligibility separate from response projection. |
| 4 | `requesterTaskAccess.ts` | Requester-visible-task relation (section 4) for both listing and single-task admission. |
| 5 | `sharedWork.ts` | Separate read/update redaction sets (section 2). |
| 6 | `deliveryProvider.ts`, authorization boundary, `coManagedRoutingDelivery.ts` | Recipient projection (section 3). |
| 7 | `ticketCollaboration.ts` | Build `customerName` from the admitted projection; null when organization-name aliases are hidden; no direct tenant read after the summary. |
| 8 | `ticketConversation.ts`, `conversationPolicy.ts` | Project author fields independently; apply organization-name aliases to `organizationName` only. |
| 9 | `slaPriorityMappings.ts` | Single transaction (section 5). |

## Ordering / risk notes

- Land the descriptor registry and the action-specific redaction context first; findings 1, 2, 3, 7, 8 then reduce to
  applying them. Finding 5 changes the effective redaction set for update commands: expect previously-permitted edits of fields
  that are update-redacted to become refused. That is the intended fix; check the ticket edit UI hides the same fields
  (`getCoManagedTicketEditor` uses `hidden(context, ...)`, so editor state follows the same set).
- Finding 2 changes the shape of the screen payload for hidden values (null/omitted, rows dropped). Check the native project
  screen components (`hiddenTaskFields` consumer) tolerate null `phaseId`/`wbsCode`/`orderKey`; a task or phase whose identifier is
  hidden is dropped rather than shown with a null id.
- Finding 6 fails closed: a customer recipient whose redactions cannot be resolved is skipped (ledger 'sent' with
  `recipient_not_permitted`), never emailed with raw fields. Expect fewer notifications only in the broken-policy case.
- Finding 4 narrows who can enumerate/comment: contact-scoped contacts lose access to projects the portal hides from them.
  Same-client contacts with client-wide scope are unaffected.
- Finding 9 changes lock order; follow the fixed order documented in `policy.ts` (entitlement, sponsor, relationship, customer) and
  keep identity/permission rows locked `FOR SHARE` in the same transaction.
- No migrations expected. If a descriptor needs a new persisted field, stop and record it in `SCRATCHPAD.md`.
- Every finding is a judgment with evidence, not proof. For each feature the implementer confirms by reading the code on
  `main`, then either fixes it with a regression test that fails without the fix or records why it is not real (file:line fact).
  Findings marked `verifyFirst` in `features.json` must be re-confirmed first and closed with evidence if already fixed.

## Acceptance Criteria (Definition of Done)

- For each of the nine source findings: a regression test that fails without the fix, or a refutation recorded in
  `SCRATCHPAD.md` with file:line evidence.
- No co-managed shared-work reader/receipt/notification re-reads a redactable value (organization name, assignee name, phase/task
  structural fields, joined project columns) outside the projection.
- Update commands use the update redaction set; a read-visible, update-redacted field cannot be changed.
- A customer hand-back notification never contains a field the recipient's ticket-read policy hides.
- A contact-scoped requester cannot list tasks, read threads or create comments on a project the portal hides, nor on a task with
  a non-visible status mapping.
- Revoking `co_management:manage` while a mapping save is in flight cannot result in a mapping write after the revocation commits.
- `docs/AI_coding_standards.md` followed; existing shared helpers reused (no near-duplicate alias lists).
- All items in `features.json` implemented or closed with evidence; all tests in `tests.json` implemented.

## Data / API / Integrations

Server actions affected (response shape only): `getCoManagedSharedProjectScreenAction`, `assignCoManagedProjectTaskAction`,
`getRequesterSharedTaskIdsAction`, `createRequesterTaskCommentAction`, `getCoManagedTicketScreenAction`,
`getCoManagedTicketConversationScreenAction`, `saveSharedTicketEditAction`, `saveCoManagedSlaPriorityMappingsAction`; the projects
model `getMaskedByIds` loader and Smart Search project entity; the co-managed routing delivery adapter.

## Security / Permissions

All changes tighten authorization or projection; none relax. Opaque-denial convention (`CoManagedSharedWorkError`, 404 not 403)
is preserved. The shared-work tests use the real schema where the fix touches queries.

## Open Questions

- Should hidden phase/task structural fields be nulled or should the whole row be dropped? Default per the source fix:
  drop rows when a resource or required identifier is hidden, null or omit every other hidden value.
- Should the update-action context's `redactedFields` be the update set alone or update union read? Default: update union
  relationship, with `readRedactedFields` also exposed for display; confirm against the nested read/update call in `editCoManagedTicket`.

## Source cards

| Card id | Original title | Original PR |
| --- | --- | --- |
| 3fc58699-37b4-5be5-9a08-fe1a5a2ec401 | Security: authz in CO_MANAGED_PROJECT_COLUMNS | https://github.com/Nine-Minds/alga-psa/pull/4040 |
| ccc5393b-c03e-587d-b415-40ed26f05752 | Security: authz in getCoManagedSharedProjectScreen | https://github.com/Nine-Minds/alga-psa/pull/4064 |
| c2840b1c-d843-5386-9506-504c45043f05 | Security: authz in assignCoManagedProjectTask | https://github.com/Nine-Minds/alga-psa/pull/4079 |
| 75ddc34e-c348-533e-a338-9837ae1e0b01 | Security: authz in authorizeRequesterProject | https://github.com/Nine-Minds/alga-psa/pull/4055 |
| 01965b7c-83c3-55a2-995b-ac47a3e022f7 | Security: authz in loadCoManagedHomeFacts | https://github.com/Nine-Minds/alga-psa/pull/4077 |
| 378d98a7-ea18-5e80-8448-da6eaae54a9a | Security: authz in customerRecipientPermitted | https://github.com/Nine-Minds/alga-psa/pull/4094 |
| d06fbed7-f046-5515-b87c-48c3945ed133 | Security: authz in getCoManagedTicketScreen | https://github.com/Nine-Minds/alga-psa/pull/4077 |
| 63850143-607c-5318-9034-c5894c15d09b | Security: authz in readConversation | https://github.com/Nine-Minds/alga-psa/pull/4077 |
| c48bbb25-8d16-5706-b306-d95fb2ff03a5 | Security: authz in replaceCoManagedSlaPriorityMappings | https://github.com/Nine-Minds/alga-psa/pull/4022 |
