# Scratchpad — Enforce co-managed field redactions on shared tickets, projects and conversations

- Plan slug: `security-co-managed-shared-work-redaction`
- Created: `2026-11-12`

## What This Is

Rolling log of discoveries and decisions. Source findings are in `source-findings.md` (verbatim; do not edit). The findings were
written against earlier merge commits; the status below was re-read on `main` at `88c634d5b5` (2026-11-12). Line numbers have
shifted slightly; locations in `features.json` are the current ones. Every finding is a judgment, not proof: confirm by reading,
fix with a failing-first regression test, or record a file:line refutation here.

## Status on main (2026-11-12), per finding

- F001 (`CO_MANAGED_PROJECT_COLUMNS`, 3fc58699): STILL PRESENT. `projectFieldMask.ts:49-57`: `client_name` aliases are the
  organization aliases + `client_id`; none of `clients.client_name`, `contacts.full_name` (`contact_name` only has
  `contact_name_id`), `statuses.name` (`status_name` only has `status`). `isCoManagedReadFieldHidden` matches exact/prefix paths
  only, so `clients.client_name` does not match `client_name`. Consumers: `packages/projects/src/models/project.ts` (masked loader
  ~L195-235, selects `clients.client_name`, `contacts.full_name`, `s.name`) and
  `ee/server/src/services/smartSearch/entities/project.ts` (~L140-190; `c.client_name`, `ct.full_name`, `s.name`). Same gap
  applies to `CO_MANAGED_TASK_COLUMNS` (`priority_name`, `status_name`, `assigned_to_name`): check `priorities.priority_name`,
  `statuses.name`, `users.*`.
- F002 (`getCoManagedSharedProjectScreen`, ccc5393b): STILL PRESENT. `projectScreenRead.ts:87-91` phases return
  `phaseId/projectId/wbsCode/orderKey` unconditionally and `project_phases` resource hiding does not drop rows (only name is
  nulled); `:134-135` tasks return `phaseId`, `wbsCode`, `orderKey`, `taskCreatedAt`, `taskUpdatedAt` unconditionally. Also
  `coManagedHiddenTaskFields` (L43-56) knows `phase_id` is hidden but the payload ignores it. Also check status rows (`statuses`,
  `statusesByPhase`: `color`, `icon`, `displayOrder`, custom names) and `redactedFields: [...redacted]` echoing the raw policy
  to the MSP user (the screen returns the effective redaction list; confirm that is intended).
- F003 (`assignCoManagedProjectTask`, c2840b1c): STILL PRESENT. `projectTaskAssignments.ts:41` passes
  `hidden: fields => isCoManagedReadFieldHidden(context.redactedFields, fields)` which `sharedWorkAssignees.ts:eligiblePerson`
  tests against the CANDIDATE's home redactions (`home.redactedFields`), not the acting user's. Receipt returns `option.name` at
  L86 and L95; replays return the stored receipt at L60-61 (`findCoManagedTaskReplay`). The stored snapshot `assignee_name` and
  the audit `changes.msp_assignee.name` also carry the name; the audit read path masks via `CO_MANAGED_AUDIT_DERIVED_ALIASES` -
  confirm that path and the stored replay receipt both go through the masker.
- F004 (`authorizeRequesterProject`, 75ddc34e): STILL PRESENT. `requesterTaskAccess.ts:42-58` filters by `client_id`,
  `is_inactive`, `show_tasks` only (and `contact.client_id`); no `applyProjectVisibilityFilter`
  (`@alga-psa/authorization/portal/visibility`), no `getClientContactVisibilityContext`
  (`@alga-psa/authorization/portal/visibility.server`; co-managed already depends on `@alga-psa/authorization`).
  `listRequesterSharedTaskIds` (L62-72) lists all tasks with no `psm.is_visible` predicate; `requesterSharedTaskIds` returns every
  task id for `co_managed` workspaces. Portal references: `client-project-details.ts` `getProjectWithConfigInternal` (L47-75) and
  `getClientProjectTasks` (`psm.is_visible = true`, L173-177). Callers: `server/src/lib/actions/coManagedRequesterTaskActions.ts`.
- F005 (`loadCoManagedHomeFacts`, 01965b7c): STILL PRESENT. `sharedWork.ts:108` returns only `read?.redactedFields`;
  `withCoManagedSharedPrincipal` (L154-185) builds `redactedFields` from `home.redactedFields` + relationship.
  `eligiblePerson` in `sharedWorkAssignees.ts` and `ticketEditing.ts` (`editableFields`, L119-124, `hidden(context)` and
  `hidden(readContext)`) are consumers. `customerWork.ts:75` already uses `decision.redactedFields` for the requested action
  (reference behavior for the customer side).
- F006 (`customerRecipientPermitted`, 378d98a7): STILL PRESENT. `deliveryProvider.ts:40-53` returns boolean; the authorizer is
  `packages/authorization/src/ticketRecordAuthorization.ts:178-225` (`authorizeTicketRecordAccess`) which discards
  `decision.redactedFields`; `pendingRouting` L169-172 only attaches `redactedFields` for `sponsorSide`;
  `server/src/lib/notifications/coManagedRoutingDelivery.ts:40` defaults to `[]`. `DeliveryRecipient.redactedFields` is optional
  in `shared/lib/coManagedDelivery.ts:15-23` (make required-by-construction or fail closed). `planTicketComment` already attaches
  sponsor-side projections.
- F007 (`getCoManagedTicketScreen`, d06fbed7): STILL PRESENT. `ticketCollaboration.ts:53` reads `tenants.client_name` directly,
  returned at L60. `ticketQueue.ts:180/227` masks `workspace_name` via `workspaceNameAliases`. Extra: `sharedWorkRead.ts:276,295`
  returns `customerName: customer?.client_name` in the shared summary/list `admit` with NO org-name redaction check
  (`fields` are redacted but `customerName` is not); `CoManagedCustomerTickets.tsx:52` renders it. Audit it (F012).
- F008 (`readConversation`, 63850143): STILL PRESENT. `ticketConversation.ts:68,90` selects tenant `client_name` as
  `actor_organization_name`; L116 `hideAuthor` uses `authorSources` from `conversationPolicy.ts:6-7` which lacks `client_name`,
  `tenants`, `organizationName`. NB: `actor_organization_name` is also stored per reference comment (`c.actor_organization_name`)
  and for private comments (`c.actor_organization_name`): all author-organization values must go through the org-name aliases.
  `projectCoManagedNotificationSnapshot.actorOrganization` already combines author + org aliases (notification side is the model).
- F009 (`replaceCoManagedSlaPriorityMappings`, c48bbb25): STILL PRESENT. `slaPriorityMappings.ts:61-62` runs `sponsorContext`
  (which opens its own transaction inside `getCoManagedCollaborationPolicy`) and `hasCoManagedLocalPermission(db, ...)` without
  `lock=true` and outside the L63 transaction. `hasCoManagedLocalPermission` already supports `lock` inside a trx;
  `policy.ts:lockPolicy(trx, actor, target, write)` is the in-transaction relationship/sponsor/lifecycle lock (not exported for
  sponsors: only `lockCoManagedCustomerPolicy` is, and it forbids non-customer actors). Export a sponsor-side in-trx variant.

## Decisions

- (2026-11-12) One feature per finding (F001-F009) plus shared infrastructure features (F010-F016) so the mechanism lands once.
- (2026-11-12) All nine findings were re-confirmed present, so none is marked `verifyFirst`. The two audit sweeps (F012, F016)
  are hypotheses of this plan, not source findings, and are marked `verifyFirst`.
- (2026-11-12) For update-action contexts, effective `redactedFields` = update set + relationship set; `readRedactedFields` is
  also exposed. Commands needing both use the union of redactions (intersection of allowed fields).

## Discoveries / Constraints

- `isCoManagedReadFieldHidden` is exact-or-dotted-prefix matching in both directions (`path === name`, `path.startsWith(name.)`,
  `name.startsWith(path.)`). A table-qualified redaction (`clients.client_name`) only hides a field whose alias list contains
  that exact string or a prefix/extension of it. That is why concrete source columns must be descriptor entries.
- Redaction lists are free-form customer input (`replaceCoManagedRedactedFields`, `policy.ts:~315-320`). Non-string entries throw
  `CoManagedSharedWorkError`; keep that.
- `withCoManagedSharedWork(... 'update')` is commonly nested with a `'read'` call on the same transaction (ticket edit,
  `getCoManagedTicketScreen` capability probe). Lock order matters (UPDATE before SHARE, see comments in `ticketCollaboration.ts`).
- Existing tests to extend: `packages/co-managed/src/__tests__/{redaction,organizationNameRedaction.behaviour,sharedProjectTaskQueue,
  deliveryRecipients,routingDeliveryReauth,conversationAuthor,ticketAssignmentsAuthz}.test.ts`,
  `packages/projects/src/models/project.maskedByIds.test.ts`, and DB-backed
  `server/src/test/integration/coManaged{ConversationAuthorShaping,TaskConversations,L3cTaskEditing,SharedEdit,L3cScopeAndSearch}...test.ts`
  (they mock `withCoManagedSharedWork` to inject `redactedFields`; follow that harness).

## Commands / Runbooks

- Package tests: `cd packages/co-managed && npx vitest run src/__tests__/<file>`; projects model test:
  `cd packages/projects && npx vitest run src/models/project.maskedByIds.test.ts`.
- Integration: see `server/src/test/integration/coManaged*.integration.test.ts` and the `alga-test-env-setup` skill.
- Finding sweep: `grep -rn "client_name" packages/co-managed/src` and `grep -rn "'tenants').*first('client_name')"`.

## Links / References

- Source PRs: #4040, #4064, #4079, #4055, #4077, #4094, #4022.
- Key files: `packages/co-managed/src/{projectFieldMask,projectScreenRead,projectTaskAssignments,requesterTaskAccess,sharedWork,
  deliveryProvider,ticketCollaboration,ticketConversation,slaPriorityMappings,sharedWorkProjection,sharedWorkAssignees,
  conversationPolicy}.ts`; `packages/authorization/src/ticketRecordAuthorization.ts`;
  `server/src/lib/notifications/coManagedRoutingDelivery.ts`.

## Open Questions

- Whether the screen payload should echo `redactedFields` (the full effective redaction list) to the MSP user at all.

## Draft implementation on ecd1fe7b1a

The checkout started clean on `codex/seattle-805ae5e0-24b7-4389-b3b8-a2dc564669b2`. The repository copy comes from plan `pl-378adda7` revision 1. The source findings are preserved byte for byte. No schema changes were needed.

| Features | Implementation and regression coverage |
| --- | --- |
| F001, F010 | `projectFieldMask.ts` defines project, phase, task and mapping descriptors. The project list and Smart Search use the same descriptor-derived SQL masking. T001 and T002 exercise real joins and the resulting candidate. T003 enumerates physical and joined outputs. |
| F002, F011 | `projectCoManagedRow` suppresses resources and required identifiers and nulls other hidden fields. Snapshot masking delegates to it. Project screen, task list, reference display and editor baseline use the effective projection. Hidden ordering keys use a visible identifier for ordering. T004 exercises the PostgreSQL reader and the native data-source null handling. The screen retains its existing effective policy list for response compatibility. |
| F003 | The task command checks candidate eligibility using the candidate's authority, then projects the fresh or stored receipt for the acting technician. T005 tightens the relationship policy after an unredacted operation and checks fresh writes, replay and ineligible candidates. |
| F004, F015 | `requesterTaskAccess.ts` shares one transaction-scoped task relation for listing and individual access. It applies the portal contact scope, client ownership, active-project and task-config predicates, and the portal's visible-status mapping predicate. T006 and T007 exercise the same fixture through listing, thread reads and writes. T007 uses PostgreSQL to test parity against the actual relation. |
| F005, F013 | `sharedWork.ts` retains distinct read and update redactions and adds relationship redactions to each. Ticket editor capabilities and mutations intersect permissions. Project-task editing and assignment also intersect policies. Customer-local commands still receive the requested action's decision and their dual-action callers retain both checks. T008 verifies read, edit and rejection through the actual editor and save boundary. T009 covers selection in the admission unit and PostgreSQL tests. |
| F006, F014 | `authorizeTicketRecordAccessDecision` exposes the allowed decision alongside the original throwing row API. Routing recipients carry their current projection and delivery finalizes unavailable projections as `recipient_not_permitted`. T010 tests the actual pending provider and each adapter payload against the delivery ledger, including the unredacted control. |
| F007, F008, F012 | Ticket detail takes the customer name from the admitted summary. The summary and list use the same organization projection. Ticket, task and handoff conversations mask organization attribution independently. T011 to T013 cover detail, summary, list and customer, contact and reference authors. |
| F009, F016, F017 | The sponsor policy lock authorizes and retains identity, permission, lifecycle and relationship state in the mapping replacement transaction. T014 blocks the save on a concurrent uncommitted role revocation, commits the revocation, and confirms the original mapping survives. It also covers non-sponsor, non-manager and successful replacement cases. |

### Organization-name audit

- The baseline already masked plain `client_name` on the customer ticket list and screen. At `ecd1fe7b1a`, `sharedWorkRead.ts:286-306` projected the list label and `ticketCollaboration.ts:55-56` masked the independently fetched screen label. The confirmed gaps were the independent fetch, qualified aliases and conversation attribution. The live screen now takes the admitted summary value at `ticketCollaboration.ts:56`. `sharedTicketDetails.ts` also applies canonical organization aliases to the joined client label.
- `ticketQueue.ts:184,218,241-243` already masks the workspace label before the searchable and exportable relation. `projectTaskQueue.ts:13-16` reads the project label through the existing scoped matcher. A task-resource policy suppresses tasks while retaining the independently visible project name and organization.
- `policy.ts:339-380`, `acceptance.ts:31-66` and `delegatedAdministration.ts:48-77` read organization labels for relationship administration and setup, under their own management or policy-reader authorization. `archiveReads.ts:89-110` serves sealed participation evidence under archive admission. Neither is a live shared-work reader. `actorReferences.ts`, `sharedWorkAudit.ts`, `ticketHandoffs.ts` and participation-evidence writers retain attribution for audit and event processing. The live readers and routing adapter project the stored labels before disclosure.

### Transaction audit

- In `slaPriorityMappings.ts`, `sponsorContext` and the unlocked management probe now only serve the read-only screen. Replacement uses `lockCoManagedSponsorPolicy` and retains its locks through validation and write. Its lock order is entitlement, sponsor, relationship and customer.
- The adjacent scope, staff and redaction mutations already take the policy lock within their writing transactions at `policy.ts:245-246,294-295,327-328`. Acceptance and decline recheck and retain authority at `acceptance.ts:94,165`. Relationship closure, independent upgrade and purchase admission already check current locked permission rows at `relationshipClosure.ts:83`, `independentUpgrade.ts:62` and `upgradePurchase.ts:39`. The delegated-administration capability probe at `delegatedAdministration.ts:194` is read-only, and writes have their own admission transaction.

### PSA and workspace

PSA and card state agree on ticket `alga-2026-0003801` (`d8a58b06-4a3e-41b5-ab15-2c8ffc8134c9`), linked as `created-internal` to card `805ae5e0-24b7-4389-b3b8-a2dc564669b2`. The API confirmed Nine Minds LLC, an empty contact, PSA development, In Progress, Medium, Dev Team, and one internal Development started comment (`9ab70e66-9460-4998-b5df-39dc4351361d`). The assigned user matched the team's manager. Team assignment defaults the primary to the lead, and clearing the primary removes the team (`shared/services/tickets/teamAssignmentCore.ts:40-42,206-219`). The link, ticket and original card fact were retained.

The board had resumed the web service before the draft started. The Compose server was stopped and the card's `dev-server` and user `alga-workspace-source.timer` were suspended for the draft so automatic repair could not start it. PostgreSQL remained available. Test fixtures used isolated database names and the merged CE and EE migrations.

### Verification

| Command or suite | Result |
| --- | --- |
| Workspace DB runner for `smartSearch.projectRedaction`, `coManagedSharedEdit`, `coManagedTicketHandoffHistory`, `coManagedTicketQueue`, `coManagedTicketSla` and `coManagedSlaDelivery` | 49 passed across six suites. The race test observed a PostgreSQL blocker, then rejected the save after revocation committed. |
| Server Vitest for co-managed task editing, requester conversations, author shaping, routing delivery, project scopes and search, comment access, the masked model, the native project data source and screen, the task queue and the ticket section | 145 passed across 11 suites. |
| Server Vitest rerun for task editing, project scopes and search, and the masked model after the final alias and receipt adjustments | 37 passed across three suites. |
| Server Vitest for assignment panels and the project-task editor | 16 passed across two suites, including a masked receipt replacing a previously visible name in the UI. |
| `npm -w @alga-psa/co-managed test` | 818 passed, four skipped by the package configuration. |
| `npm -w @alga-psa/authorization test` | 378 passed. |
| Co-managed, authorization, projects and server typechecks | Passed. The server typecheck required a 12 GiB Node heap after the default heap ran out. |
| Authorization and projects package builds | Passed. |
| Enterprise Turbopack build | The host compiler could not traverse `secrets/tenants` while analyzing `packages/jobs/src/lib/migrations/conversionWorker.ts`. The tenant-secret permissions were left intact. |

The final passing project rerun covers a qualified `projects.start_date` redaction, which leaves the project row and its other visible fields in place. The final receipt regression also covers a hidden reference identifier and verifies the write rolls back.

The task WBS prefix comes from its parent phase (`shared/lib/projects/projectTaskWriteCore.ts:163-176`). A qualified phase WBS redaction therefore also masks task WBS values. The focused T004 rerun passed with that qualifier. The staged server typecheck also passed.

The full Enterprise webpack build also failed in this guest. Its compile worker reached the 8 GiB V8 heap limit and exited with SIGABRT before emitting the bundle. The authorization and projects package builds, scoped tests and server typecheck passed independently. The final verification below supersedes these build attempts.

## Review repair

- Shared task and project summaries use the canonical project-family descriptors. Hidden task or project identifiers deny the corresponding top-level summary. A hidden phase link suppresses the nested phase reference. Hidden parent WBS sources also suppress the derived task WBS. The PostgreSQL regression redacts these sources independently.
- The project queue and screen share one collaboration flag projection. A hidden mapping phase suppresses the phase-local mapping and task status reference. Real project defaults remain available, including as a phase fallback.
- Task editor and conflict snapshots use the current reference projection. A hidden reference identifier or revision removes the usable revision token. The command rejects either hidden concurrency token before invoking the writer or returning a stored receipt. Authorized fresh and replayed receipts pass through the same token projection.

The review rerun passed 162 tests across seven server suites, including the PostgreSQL reader and command regressions, model masking, and the native screen and editor tests. The co-managed package passed 818 tests with four configured skips. Co-managed and server typechecks passed. The application server stayed stopped.

## Assigned queue and editor status review

- The assigned queue applies the task-family admission mask and the shared participation projection before returning rows. Hidden task or reference identifiers suppress rows. Hidden revision and assignment-presence fields return null. The cursor comes from the last visible reference and is emitted only when another visible row exists.
- The editor and screen share the phase-status policy. Editor snapshots and conflict snapshots show a null status for a hidden phase-local mapping. Choices and write validation retain project-wide mappings and use the same phase scope. This lets a technician select an allowed default even when the current mapping is hidden.
- PostgreSQL coverage includes policy changes between pages, skipped and trailing denied references, both conflict reasons, rejected phase-local writes, and authorized writes to project-wide and phase-local mappings.
- A read-only PSA check confirmed the existing card link and one internal Development started comment. The ticket's primary assignee still matches the Dev Team lead.

Review identified a separate history path in `projectTaskAudit.ts` that still returned stored phase-local status IDs. The repair below closes that path.

Verification passed for 170 server tests across eight suites and 818 co-managed package tests with four configured skips. Server and co-managed typechecks passed. The Compose server remained stopped and PostgreSQL stayed available.

## Task history repair

The PostgreSQL test in `coManagedL3cTaskEditing.integration.test.ts` reproduced the disclosure on `c4e9ea762e`. After changing the policy to hide `project_tasks.phase_id`, the history response still included the old phase-local mapping ID.

History now uses the task admission mask and the same status sources as the editor. When phase associations are hidden, one tenant-scoped query checks historical IDs against project-wide mappings for the task's current project. The reader omits the entire status change if either endpoint is hidden or missing. Other changes and authorized project-wide transitions remain visible. A hidden task identifier denies history access.

The regression checks both directions of a transition, an authorized transition between two project defaults, and denial under a hidden task identifier. All 170 targeted tests across eight server suites passed. The co-managed package passed 818 tests with four configured skips. The co-managed and server typechecks passed.

## Final build verification

The full Enterprise webpack build passed for the source in `3015b31677` with the app server stopped. It generated all 78 static pages and finished build tracing. The tenant secret permissions were unchanged.

```sh
EDITION=enterprise NEXT_PUBLIC_EDITION=enterprise NEXT_TELEMETRY_DISABLED=1 NEXT_BUILD_CPUS=2 NODE_OPTIONS=--max-old-space-size=18432 npm -w server run build:enterprise
```

## Category under a hidden subcategory

A category change clears the subcategory, so `editableFields` now offers `category_id` only when `subcategory_id` is visible in both the read and update contexts. The editor, option search, closure preflight and save all use that function. The rule does not depend on the ticket's data, which would reveal whether a hidden subcategory exists. Under the restriction, a same-value or standard-equivalent category submission is now refused like any other frozen field. `toAuthorizedNativePatch` keeps its guard beside the write. If the policy is tightened while a ticket is open, the save is refused with the generic message until reload.

The Grid (Bento) category picker also disables when `subcategory_id` is frozen (from `4074601c06`, on main). Shared tickets never make `subcategory_id` editable, so that picker stays disabled on a shared ticket with or without a restriction. This repair does not change it.

Checks: the shared-edit suite (12) and ITIL co-managed edit suite (3) with `DB_PORT=5432`, the data-source (11) and Entry gating (7) unit tests, and the co-managed package (819 passed, 4 skipped). The three policy cases failed before the fix. The Enterprise build was not rerun.

## Repair: assignment prompt under a hidden reference revision (PR #5083 review)

The shared project screen invited "Assign this task to edit it" and showed "Assign to me" even when
`assignCoManagedProjectTask` would refuse the receipt (revision or reference ID hidden). The screen read now
returns `assignmentAvailable`, computed by the predicate the command uses, over the merged read and update
redactions. The server refusal is unchanged. The review guide's `unassigned-prompt` evidence predates this.
