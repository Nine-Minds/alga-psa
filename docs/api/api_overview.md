# API Overview

> 👉 **New to our APIs?** Check out our [Getting Started Guide](api_getting_started_guide.md) for a quick introduction to using our APIs.

## 1. Introduction
This document outlines the design and architecture of the AlgaPSA APIs. Our APIs are implemented using Next.js for the backend and take a REST-ish approach, leveraging Next.js API routes along with our existing actions system.

> 📝 **Note:** The AlgaPSA hosted environment is available at `algapsa.com`. If you are running an on-premise installation, replace this with your configured domain.

## 2. API Editions

Our APIs are segmented into two editions:

### Community Edition (CE)
- Located in the `server/src/api/` directory
- Available in both CE and EE deployments
- Core functionality APIs
- Accessible to all deployments

### Enterprise Edition (EE)
- Located in the `ee/server/src/api/` directory
- Only available in EE deployments
- Advanced features
- Current EE-only APIs:
  - Tenant Provisioning API (see [tenant_provisioning_api.md](tenant_provisioning_api.md))
  - Hudu Integration Status API (see Section 6)
  - Appliance Console API (see Section 6)

The edition is controlled by the `EDITION` environment variable:
- `EDITION=community` for CE deployments
- `EDITION=enterprise` for EE deployments

## 3. Core Architecture
- **Technology Stack:**
  - **Next.js:** APIs are built using Next.js API routes, which integrate seamlessly into the existing Next.js application.
  - **Node.js:** Underlying runtime environment.
  - **Zod:** Used for schema validation of incoming requests.
  - **NextAuth Augmentation:** Our NextAuth integration (defined in `server/src/types/next-auth.ts`) includes extended fields such as `proToken`, `tenant`, and `user_type`. These fields support role/permission claims in the JWT for authorization via our RBAC infrastructure.
  - **Existing Actions:** APIs leverage existing server actions for business logic implementation.

## 4. Security Framework
- **Authentication:** 
  - API key-based authentication for all API endpoints
  - API keys are associated with specific users and tenants
  - Keys can be created, managed, and revoked through dedicated API endpoints
  - Middleware validates API keys and attaches user context
  - API keys can be set to expire and are automatically deactivated
  - API key management through server actions:
    - `createApiKey`: Create a new API key
    - `listApiKeys`: List all API keys for the current user
    - `deactivateApiKey`: Deactivate an API key
- **Authorization:**
  - Role-Based Access Control (RBAC) system integration
  - NextAuth configuration extends User, Session, and JWT types
  - Role claims embedded in JWTs during authentication
  - Middleware enforces role-based permissions
  - 401/403 responses for authentication/authorization failures
  - Project, ticket, quote and asset responses are projected through the caller's authorization decision: fields the caller's policy hides are omitted (values derived from them are `null`), and a single record the policy denies for that caller returns `404` rather than `403`, so the response does not confirm the record exists. Lists, search, export and stats drop suppressed rows before paging and counting. A caller missing the RBAC permission outright still gets `403`.
- **Client scope for API keys:**
  - `buildAuthenticatedApiContext` (`apiMiddleware.ts`) stamps the key's `apiKeyId` on `context.user`, so authorization bundles assigned to the API key (target type `api_key`) are folded into every kernel check alongside the bundles of the key's user, roles, and teams.
  - A key narrowed to a set of clients sees, lists, counts, and attaches to only those clients' records. `ClientService`, `ContactService`, `InteractionService`, `TicketService`, `TimeEntryService`, and `TimeSheetService` narrow list and get queries by the caller's client scope in SQL, and pages are built with the shared `projectNarrowedPage` helper (`packages/authorization/src/pagination/narrowedPage.ts`), so totals and pagination come from the narrowed set. A rule that denies every row fails closed.
  - Out-of-scope targets behave as missing: get-by-id returns `404`, and `POST /api/v1/documents` returns `404 <Label> not found` when the target client or contact is out of scope (checked after RBAC and existence checks).
  - Refused creates have no side effects: `TimeEntryService.create` runs the create-scope gate before resolving the time sheet, so an out-of-scope create returns `403` without creating a sheet.
  - MCP tools that call these services with the key's identity are narrowed the same way. Narrowing adds no schema change, so the OpenAPI spec is unaffected.

## 5. Standard Conventions
### API Structure
- **Controllers:** Contain business logic
- **Routes:** Define Next.js API endpoints
- **Schemas:** Zod validation for request/response payloads
- **Actions:** Integration with server actions
- **Middleware:** Authentication and authorization handlers

### Common Patterns
- RESTful endpoint design
- Consistent error handling
- Standard HTTP status codes
- Structured response formats

### API Key Management
API keys can be managed through the user interface by navigating to your User Profile settings and scrolling to the "API Keys" section. The underlying implementation uses server actions in `server/src/lib/actions/apiKeyActions.ts`:

- **Creating API Keys:**
  ```typescript
  const result = await createApiKey(
    "Development API key",           // Optional description
    "2026-02-10T12:00:00Z"          // Optional expiration date
  );
  // Returns:
  {
    api_key_id: "uuid",
    api_key: "generated-api-key",    // Only shown once upon creation
    description: "Development API key",
    created_at: "2025-02-10T12:00:00Z",
    expires_at: "2026-02-10T12:00:00Z"
  }
  ```

- **Listing API Keys:**
  ```typescript
  const keys = await listApiKeys();
  // Returns:
  [
    {
      api_key_id: "uuid",
      description: "Development API key",
      created_at: "2025-02-10T12:00:00Z",
      last_used_at: "2025-02-10T12:30:00Z",
      expires_at: "2026-02-10T12:00:00Z",
      active: true
    }
  ]
  ```

- **Deactivating API Keys:**
  ```typescript
  await deactivateApiKey("api-key-id");
  ```

- **Using API Keys:**
  Include the API key in the `x-api-key` header for all API requests:
  ```http
  GET /api/some-endpoint
  x-api-key: your-api-key-here
  ```

## 6. Available APIs

### Community Edition APIs

=======

The following REST API groups are available in the Community Edition under the base path `/api/v1/`:


- [API Rate Limiting and Webhooks](api-rate-limiting-and-webhooks.md)
- [Unified Full-Text Search](search.md)
- **Tickets** — Create, read, update, and close service tickets; manage comments, time entries, assignments, and files. Includes ticket bundling, asset links, agent/team assignment, and watch-list management sub-resources (see below). `POST /api/v1/tickets` applies the board's default user and team when `assigned_to` and `assigned_team_id` are omitted, the same as Quick Add and inbound email; send `null` for either field to opt out (see the 2026-11-18 entry in `CHANGELOG.md`). `GET /api/v1/tickets` supports a `fields` query parameter for sparse field sets; pass `fields=tags` to include each ticket's tag array in the response — each entry contains `tag_id`, `tag_text`, `background_color`, and `text_color`. The endpoint also accepts a `sort` query parameter validated against an explicit allowlist; passing an unrecognised sort key returns `400 Bad Request` rather than a database error. Pass `sort=latest_activity_at` (with optional `order=asc` or `order=desc`) to order results by the most recent visible activity on each ticket — the newest of the ticket's own timestamps and its latest non-draft, non-deleted comment. `created_at` is accepted as a sort alias for the underlying `entered_at` column. `latest_activity_at` is also available as a selectable response field (its value is an ISO timestamp string); for client-portal callers the field is computed from non-internal comments only, so internal notes do not expose their timing to portal contacts.
- **Opportunities** — Manage sales opportunities from creation through close. Create deals with a required next action, link quotes, record qualification evidence, and mark outcomes won or lost. `PATCH /api/v1/opportunities/{id}` accepts a partial body and is an alias for `PUT`. `POST /api/v1/opportunities/{id}/stage` moves an open deal to a different stage in the same pipeline without closing it. `expected_close_date` is returned as a `YYYY-MM-DD` date string. For opportunities managed by a pipeline automation flow, `pipeline_id`, `stage_id`, and `probability` are flow-owned and are rejected on `PUT`/`PATCH` — use `/stage` to advance flow-managed deals between stages.
- **Assets** — Register hardware assets, schedule maintenance, map relationships between devices, drive RMM actions, and link assets to tickets (see below). On `POST /api/v1/assets`, `asset_tag` is optional: omit it or send an empty string to have the tag allocated from the tenant-wide `ASSET` sequence, prefixed with the client's asset prefix when one is set. A supplied tag must be unique in the tenant (compared case-insensitively after trimming leading and trailing spaces); a tag already used by another asset or held by a printed label returns `409` with code `ASSET_TAG_CONFLICT`, on create and on `PUT /api/v1/assets/{id}`. Assets also carry procurement fields, contact assignment history, a tenant-managed status, and optional bundle or shared-workspace groups; see the asset sections below.
- **Users** — Create and administer user accounts, manage passwords and two-factor authentication, and read roles, teams, and effective permissions.
- **Billing** — Access contracts, contract lines, invoices, and billing analytics.
- **Email Templates** — Read, create, and delete per-language notification email templates. `GET /api/v1/email/templates` lists all effective templates, merging system defaults with tenant overrides, and is filterable by `name`, `language`, `category`, and `customized` (pass `customized=true` to list only templates the tenant has overridden). `GET`, `PUT`, and `DELETE` on `/api/v1/email/templates/{name}` read, upsert, and remove individual tenant overrides; on the first `PUT` the system default is cloned as the baseline. Write and delete operations require the `settings` write permission and are flagged as requiring approval in the AI/MCP tool registry.
- **Companies (Clients)** — Create, read, update, and delete client records. `GET /api/v1/clients` and `GET /api/v1/clients/{id}` include `phone_no`, `email`, and `address` fields populated from the client's default active location, so callers do not need a separate locations fetch for basic contact display. `lifecycle_status` (`active`, `prospect`, or `former`) defaults to `active`; prospect and former clients are hidden from the default Clients list in the AlgaPSA web UI, while `GET /api/v1/clients` returns clients of every lifecycle status. See the Client Lifecycle Status, Client Merge, and Billing Profile Contacts sections below.
- **Label Printing** — Generate PDF labels for tickets, assets, and stock inventory units via `POST /api/labels/pdf`. See **Label Printing** below.
- Additional endpoints: contacts, projects, boards, categories, priorities, statuses, time entries, schedules, and more.

#### Ticket Bundling

When multiple tickets describe the same underlying issue, they can be grouped under one *master* ticket using the bundle sub-resource at `/api/v1/tickets/{id}/bundle`. This feature is available to both PSA and AlgaDesk tenants.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/tickets/{id}/bundle` | Return the ticket's bundle role (`master`, `child`, or `standalone`), the master ticket, children, and settings |
| `POST` | `/tickets/{id}/bundle` | Create a bundle with `{id}` as master. Requires `child_ticket_ids` (array of UUIDs); accepts optional `mode` (`link_only` or `sync_updates`, default `sync_updates`) |
| `DELETE` | `/tickets/{id}/bundle` | Detach all children and remove bundle settings |
| `POST` | `/tickets/{id}/bundle/children` | Add additional child tickets to an existing bundle |
| `DELETE` | `/tickets/{id}/bundle/children/{childId}` | Remove one child; bundle settings are cleaned up when the last child is removed |
| `POST` | `/tickets/{id}/bundle/promote` | Promote a child ticket to become the new master |
| `PUT` | `/tickets/{id}/bundle/settings` | Update `mode` and/or `reopen_on_child_reply` for the bundle |

**Bundle modes:**
- `link_only` — links tickets visually without propagating state changes to children
- `sync_updates` — propagates the master ticket's status changes to all children (default)

#### Asset ↔ Ticket Links

Assets and tickets can be linked to each other (the same association surfaced in the asset and ticket detail UIs). The link is a single record readable and writable from either side.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/assets/{id}/tickets` | List tickets linked to an asset |
| `POST` | `/assets/{id}/tickets` | Link a ticket to an asset. Requires `ticket_id`; accepts optional `relationship_type` (default `affected`) and `notes` |
| `DELETE` | `/assets/{id}/tickets/{ticketId}` | Remove the link between an asset and a ticket |
| `GET` | `/tickets/{id}/assets` | List assets linked to a ticket |
| `POST` | `/tickets/{id}/assets` | Link an asset to a ticket. Requires `asset_id`; accepts optional `relationship_type` (default `affected`) and `notes` |
| `DELETE` | `/tickets/{id}/assets/{assetId}` | Remove the link between a ticket and an asset |

**Permissions:** reading links from the asset side (`GET /assets/{id}/tickets`) requires `asset:read` plus `ticket:read`. Creating or removing a link from the asset side (`POST` and `DELETE /assets/{id}/tickets`) requires `asset:update` **and** `ticket:update`, because a link changes the ticket as well as the asset. Both record decisions are made inside the write transaction: the caller must be allowed to update this particular asset and this particular ticket under their client scope and authorization policies, with both rows locked. A ticket that does not exist and one the caller may not update both return `404`, so the response does not reveal whether the ticket exists. The ticket-side routes require `ticket:update` plus `asset:read`.

**Asset documents.** `POST /assets/{id}/documents` requires `asset:update` and `document:update`, and the document itself must pass the shared document update policy in the same transaction as the asset check; a missing or refused document returns `404`. `GET /assets/{id}/documents` and the `documents` array in `GET /assets/{id}` pass every attached document through the document read policy: documents the caller cannot read are left out, and document fields the policy hides (file name, size, MIME type, upload time) are returned as `null`. Removing a document association still checks only the asset.

#### Ticket Agents and Team Assignment

Beyond the primary assignee set via `PUT /tickets/{id}/assignment`, a ticket can have additional agents and a team. These sub-resources were previously only accessible as server actions (through the AlgaPSA UI) and are now available via REST.

| Method | Path | Purpose |
|--------|------|------|
| `GET` | `/tickets/{id}/agents` | List all additional agents assigned to the ticket |
| `POST` | `/tickets/{id}/agents` | Add an additional agent. Requires `agent_id` (UUID) in the request body |
| `DELETE` | `/tickets/{id}/agents/{userId}` | Remove an additional agent; returns `400` if `userId` is not a valid UUID |
| `PUT` | `/tickets/{id}/team` | Assign a team to the ticket. Requires `team_id` (UUID) in the request body |
| `DELETE` | `/tickets/{id}/team` | Remove the team assignment from the ticket |

**Assignment consistency fix:** `PUT /tickets/{id}/assignment` previously failed with an "Invalid reference" FK error when the ticket already had additional agents. The endpoint now atomically clears and re-keys `ticket_resources` rows before updating `tickets.assigned_to`, making primary-assignee changes reliable regardless of how many additional agents are attached.

**Permissions:** all five routes require `ticket:update`.

#### Ticket Watchers

A ticket can have a watch list — users and external email addresses that receive all non-silent ticket notifications regardless of assignment. The REST API exposes full CRUD access to a ticket's watcher list.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/tickets/{id}/watchers` | List all current watchers on the ticket |
| `POST` | `/tickets/{id}/watchers` | Add a watcher. Requires `user_id` (internal user UUID) or `email` (external address) |
| `PATCH` | `/tickets/{id}/watchers/{watcherId}` | Toggle the watcher's `silent` flag; a silent watcher is tracked but excluded from notifications |
| `DELETE` | `/tickets/{id}/watchers/{watcherId}` | Remove a watcher from the ticket |

**Silent watchers:** set `silent: true` to record a watcher in reporting without delivering notifications to them. Toggle this at any time with `PATCH`.

**Migration note:** the legacy `watch_list` field on the ticket record is deprecated. Both the field and these sub-resource endpoints reflect the same underlying data; prefer the sub-resource for new integrations.

**Permissions:** all four routes require `ticket:update`.

#### Ticket → Project Links

A support ticket is often blocked on, or related to, a project task — an upgrade scheduled for next week, a hardware procurement in flight. Ticket → project-task links are a full REST resource (and therefore available through the MCP integration): an automation can list a ticket's linked tasks without scanning every project, and can create, change and remove links that were previously only editable in the web app. Because a link decides where the ticket's time bills, every write changes billing as well as the relationship.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/tickets/{id}/project-links` | List the project tasks linked to this ticket |
| `POST` | `/tickets/{id}/project-links` | Link the ticket to a project task. `task_id` is required; the phase and project are resolved from the task. Optional `phase_id` must be the task's own phase (otherwise `400`). Optional `bill_under_project` defaults to `true`. Returns `201` with the link, or `409` when the ticket is already linked to that task |
| `PATCH` | `/tickets/{id}/project-links/{linkId}` | Change `bill_under_project`, the only mutable field |
| `DELETE` | `/tickets/{id}/project-links/{linkId}` | Remove the link. The ticket and task are untouched; the ticket's time is no longer attributed to the project |

**Linking at ticket create:** `POST /tickets` accepts an optional `project_task: { task_id, bill_under_project }`. The link is written in the same transaction as the ticket, so a task that does not exist, or that the caller cannot read or update, refuses the whole create and writes no ticket. `project_task` is create-only; later changes go through the routes above.

**Billing is resolved, not requested:** `bill_under_project` asks for the ticket's uninvoiced time to bill as project work. The billing resolver adds two conditions: the project must belong to the ticket's own client, and the ticket must have exactly one such link (a ticket linked into two projects attributes its time to neither). Every link in the response carries `bills_as_project_time`, the effective outcome — the same answer the ticket page's billing badge shows. Read it rather than assuming `bill_under_project` settles the question.

Each row includes the project, phase, and task the link points to, the task's resolved status (custom mapping name, then project status, then standard status), an `is_closed` flag, and the last time the task changed. Links to projects the caller does not have `project:read` access to are silently omitted from the response, and a `linkId` that belongs to another ticket returns `404`.

**Permissions:** reading requires `ticket:read` and `project:read`. Creating, updating and deleting require `project:update` and `ticket:read`, and the project must be readable by the caller — the read decision is taken before anything is written, so a caller cannot end up with a link written and a `404` response. The inline `project_task` on ticket create also requires `project:update`; for act-as requests the permission must be held by both the effective user and the principal.

#### Ticket Templates

A ticket template is a reusable starting point for a ticket: its title, description, board, category, priority, ITIL values, tags, custom fields and a whole checklist. Templates were previously a UI-only feature; they are now available over REST (and therefore through the MCP integration), so an automation can keep them in step and apply them without rebuilding a checklist item by item.

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/tickets/templates` | List templates (paginated). Filters: `client_id` (that client's templates plus every tenant-wide one), `is_active` (omitted or `true` = active only, `false` = the inactive ones), `search` (name or ticket title substring) |
| `POST` | `/tickets/templates` | Create a template, with its whole `checklist` array in the same request |
| `GET` | `/tickets/templates/{templateId}` | Read one template with its ordered checklist, usage counts, and `referenceProblems` (fields pointing at a board, category or priority that no longer exists) |
| `PUT` | `/tickets/templates/{templateId}` | Replace the template wholesale — omitted fields are reset and the `checklist` you send replaces the stored items. `is_active` activates or deactivates it |
| `DELETE` | `/tickets/templates/{templateId}` | Delete the template and its checklist items. `409` while a non-archived recurring schedule still uses it |
| `POST` | `/tickets/templates/{templateId}/instantiate` | Create one ticket from the template and return it, exactly as `POST /tickets` does |

**Applying a template:** `instantiate` takes `client_id` (required) plus optional `contact_name_id`, `location_id`, `asset_ids`, `assigned_to`, `status_id`, `due_date` and the usual `suppressContactNotifications` / `suppressInternalNotifications` flags. The created ticket carries the template's tags, custom fields and checklist items, and records `created_from_template_id`. Prefer it over `POST /tickets` followed by one `POST /tickets/{id}/checklist` per item. The contact, location and assets must belong to `client_id`, and `status_id` must belong to the template's board — the same validation `POST /tickets` applies.

**Title tokens:** a template title may contain `{{client}}`, `{{contact}}`, `{{due_date}}`, `{{month}}` and `{{year}}`, filled in per ticket from what you pass to `instantiate`; any other `{{token}}` is rejected when the template is saved.

**Client-specific templates:** `client_id` is `null` by default, which offers the template for every client. Set it to bind the template to one client: it then only appears in that client's list and is refused (`400`) when instantiated for anyone else. Deleting the client deactivates and detaches its templates rather than deleting them; merging clients moves them to the surviving client.

**Permissions:** list and read require `ticket_template:read`, create `ticket_template:create`, update and activate `ticket_template:update`, delete `ticket_template:delete`. `instantiate` requires `ticket:create` as well as `ticket_template:read`. The whole surface is internal (MSP) only; it is not exposed in the client portal.

**Documentation links:** a template may carry a `links` array (up to 50) of documentation links, for example Hudu articles or a vendor runbook. Each entry has `system` (a built-in key such as `hudu`, or a custom system key), `external_id`, and optional `realm`, `url`, `title` and `metadata`. Every ticket created from the template — through `instantiate`, a recurring schedule, or the UI — receives a copy of these links as **reference** external links, not visible in the client portal, and a `TICKET_EXTERNAL_LINK_ADDED` event is published for each. The copy is made once, when the ticket is created: editing the template's links later does not touch existing tickets. `PUT` replaces the stored list, and the same `system` + `external_id` twice in one template is rejected with `400`. Because Hudu runs on each tenant's own host, a `hudu` link needs an explicit `url`.

#### Recurring Ticket Definitions

A recurring ticket definition (a "recurring schedule" in the UI) generates a ticket from a ticket template on a schedule, once per client on the definition — for example an annual certificate renewal for every client that uses Apple push notifications. Definitions were UI-only; they are now available over REST and through the MCP integration.

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/tickets/recurring` | List definitions. Filters: `status` (`active`, `paused`, `archived`, `all`; default `all`), `search` (name substring); `page`/`limit` paging |
| `POST` | `/tickets/recurring` | Create a definition |
| `POST` | `/tickets/recurring/preview` | Compute upcoming dates and the rendered first title for an unsaved draft |
| `GET` | `/tickets/recurring/{definitionId}` | Read a definition with its clients and effective (template + override) fields |
| `PUT` | `/tickets/recurring/{definitionId}` | Replace the definition wholesale — omitted fields return to their defaults |
| `DELETE` | `/tickets/recurring/{definitionId}` | Archive the definition (`204`). There is no unarchive; later writes return `409` |
| `POST` | `/tickets/recurring/{definitionId}/pause` | Stop generating tickets for every client |
| `POST` | `/tickets/recurring/{definitionId}/resume` | Resume generation |
| `GET` | `/tickets/recurring/{definitionId}/upcoming` | Next five due dates plus `definition_status` |
| `GET` | `/tickets/recurring/{definitionId}/occurrences` | Run history. Filters: `status` (`created`, `skipped`, `missed`, `failed`), `client_id` |
| `POST` | `/tickets/recurring/{definitionId}/clients` | Add clients: `{ "client_ids": [...] }` (1–100) |
| `PUT` | `/tickets/recurring/{definitionId}/clients/{clientId}` | Set one client's `overrides`, `contact_id`, `location_id` and `asset_ids` |
| `DELETE` | `/tickets/recurring/{definitionId}/clients/{clientId}` | Remove the client from the schedule; its occurrence history is kept |
| `POST` | `/tickets/recurring/{definitionId}/clients/{clientId}/pause` | Pause generation for one client |
| `POST` | `/tickets/recurring/{definitionId}/clients/{clientId}/resume` | Resume generation for one client |

**Definition body:** `name`, `ticket_template_id` (the template supplies title, description, checklist, tags and default board/priority/category), `overrides` (board, priority, category and assignment groups that replace the template's values for the whole schedule), `status_id`, `assigned_to`, `assigned_team_id`, `additional_agent_ids`, `recurrence`, `start_date`, `create_time` and `due_time` (HH:MM in the tenant time zone; defaults 08:00 and 17:00), `lead_days` (how many days before the due date the ticket is created; default 0), `non_business_day_policy` (`keep`, `previous`, `next`), `open_previous_policy` (`always_create` or `skip` while the previous ticket is still open), `notify_client_on_create` and `is_active`.

**Client paths:** `{clientId}` is the client's `client_id`. A client that is not on the definition returns `404`; an unknown client in the add-clients body returns `400`. Per-client overrides are layered on top of the definition's overrides.

**Upcoming dates:** `/upcoming` and `/preview` ignore pause state and already-generated occurrences, which is why `/upcoming` also returns `definition_status`. The date search follows the rule rather than a fixed horizon, so it returns five dates unless the rule ends sooner.

**Permissions:** the `recurring_ticket` resource — `read` for list, read, preview, upcoming and occurrences; `create`; `update` for replace, pause/resume and all client operations; `delete` to archive. A write that decides the board, status or assignment of future tickets, or adds clients, is also authorized as `ticket:create` for each affected client before anything is written; a refusal returns `403`.

#### Ticket Comment Cc/Bcc

Agents can Cc or Bcc one-off external email addresses when posting a public ticket comment, without adding those addresses to the ticket's ongoing watch list. Pass `cc` and/or `bcc` arrays of email strings in the request body of `POST /api/v1/tickets/{id}/comments`. Both arrays are validated: addresses are trimmed and deduplicated, a single address in both lists is promoted to `cc`, the combined count must not exceed 20 recipients, and one-off recipients are rejected on internal notes. The resolved list is persisted in the comment's `email_recipients` metadata field and returned on comment read responses; client-portal contacts can see `cc` addresses but not `bcc` entries. When the ticket has no requester email or the requester is the comment author, AlgaPSA sends a direct fallback email to the one-off recipients rather than dropping them. A one-off recipient who replies to the thread is recognized on that conversation but is never added to the ticket's permanent watch list.

**Permissions:** posting a comment with Cc/Bcc requires `ticket:update`.

#### Ticket Location Address

The single-ticket detail endpoint `GET /api/v1/tickets/{id}` includes `location_address` alongside `location_name` in its response. `location_address` is the full formatted postal address of the ticket's linked location — `address_line1`, `city`, `state_province`, `postal_code`, and `country_name` joined with commas — or `null` if the location has no address data. Use this field when building map links or displaying location context in field-service workflows; the location name alone is a poor geocoding input.

#### Client Lifecycle Status

The `lifecycle_status` field on a client record controls whether the client appears in the AlgaPSA web UI's Clients list under its default **Lifecycle** filter, which shows only `active` clients (users can change the filter to see the others). It defaults to `active` when a client is created without specifying this field. The REST API does not filter by lifecycle status: `GET /api/v1/clients` returns clients of every status. A prospect is promoted to `active` automatically when one of its opportunities is won.

| Value | Default web UI Clients list | Use case |
|-------|--------------------------------|----------|
| `active` | **Visible** (this is the default) | All live customers. Omitting `lifecycle_status` on create produces an `active` client. |
| `prospect` | **Hidden** | Prospective customers tracked in AlgaPSA before an agreement is signed. Use only when the end user explicitly requests a prospect record. |
| `former` | **Hidden** | Past clients whose relationship has ended; billing and ticket history is preserved. Use only when the end user explicitly asks to mark a client as former. |

> ⚠️ **AI/MCP callers:** omitting `lifecycle_status` creates an `active` client, which is the correct default for almost every case. Passing `lifecycle_status: "prospect"` causes the newly created client to be absent from the default Clients list in the web UI, a common source of user confusion (e.g. the MCP creating a client that then appears "missing"). Only pass a non-`active` value when the end user explicitly requests that classification.

#### Client Merge

When a company is acquired or multiple client records represent the same entity, you can merge one client into another. The source client's billing profiles — including their invoices, billing cycles, payment methods, transactions, credits, and tax settings — are re-parented to the target rather than copied, so the financial history stays intact. Work items such as tickets, projects, assets, and contacts are re-attributed to the target. The merge is permanent; the source client becomes a tombstone record and can no longer be edited or billed.

| Method | Path | Purpose |
|--------|------|-------|
| `POST` | `/clients/{id}/merge/preview` | Dry run: returns the merge plan and any blockers without committing |
| `POST` | `/clients/{id}/merge` | Execute the merge; `{id}` is the **target** client that absorbs the source |

The preview endpoint requires `client:update`; the execute endpoint requires `client:update` and `client:delete`. The execute endpoint is flagged `approvalRequired: true` in the AI/MCP tool registry so AI-driven callers prompt for human confirmation before proceeding. The preview endpoint is safe to call at any time; it identifies blockers (source already merged, tenant-default client, parent-link cycle, invalid contract cutover) and describes the full plan. `billingCycleChanges` lists the contract lines that will bill on another cycle at the target. Their rate per period stays the same, so what they charge per month changes.

Supply `source_client_id` in the request body. Additional options control per-contract date treatment (`original` vs `cutover`), contact-to-billing-profile mapping, and whether existing portal access grants are pinned to the target profile.

`billing_strategy` decides what happens to moving tickets, projects, assets, and RMM organization mappings that have no billing profile of their own. `source_profile` (the default) stamps them with the source's moved default billing profile; `target_default` leaves them unset so they inherit the target client's default profile.

#### Billing Profiles

A billing profile lets one client be billed as several sites, facilities or legal entities. Every client has exactly one default profile. Only a profile with `bills_separately: true` gets its own invoice; charges of every other profile are billed on the default profile's invoice.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/clients/{id}/billing-profiles` | List the client's profiles, archived ones included |
| `POST` | `/clients/{id}/billing-profiles` | Create a profile, optionally with all its settings |
| `GET` | `/clients/{id}/billing-profiles/{profileId}` | Read one profile |
| `PATCH`, `PUT` | `/clients/{id}/billing-profiles/{profileId}` | Rename, change settings, archive, restore or make default; only the sent fields change |
| `DELETE` | `/clients/{id}/billing-profiles/{profileId}` | Delete an unused profile; `409` lists what uses it |

A `null` setting inherits the client's value. Writes require `client:update`, plus `billing:update` when the body contains a billing setting. Without `billing:read` the billing settings are left out of every response.

`billing_cycle` sets how often the lines on the profile's invoice are billed, so one contract can hold monthly and quarterly invoices. It applies to profiles that bill separately and to the default profile, and only to lines that follow the client's billing schedule. A line charges its rate once per period; the rate is not scaled to the length of the cycle. Changing the cycle keeps billed periods and rebuilds the unbilled ones.

Point records at a profile with these fields; the profile must be an active one of the same client:

| Field | On | Effect |
|-------|----|--------|
| `billing_profile_id` | Contract line | The line's charges go to this profile. `null`: the contract's profile, then the client's default |
| `billing_profile_id` | Contract (`POST /contracts`) or its assignment | Used by every line without a profile of its own |
| `default_billing_profile_id` | Client location | Pre-filled on new tickets and assets there; contract charges do not follow it |

##### One client, one contract, several invoices

1. Create the profiles: `POST /clients/{id}/billing-profiles` with `{"name": "North office", "bills_separately": true}`, once per invoice you want besides the default one.
2. Assign each contract line: `PUT /contract-lines/{id}` with `{"billing_profile_id": "…"}`, or send the field when attaching the line. Lines without a profile stay on the default profile's invoice.
3. Check the split: `GET /contracts/{contractId}/billing-trace` returns, for every active line, the profile its charges go to and the profile whose invoice carries them. This works while the contract is still a draft.
4. Activate the contract: `PUT /contracts/{contractId}/assignments/{clientContractId}` with `{"is_active": true}`. Periods and amounts exist only from here on.
5. List the invoices to create: `GET /invoices/billable-periods?client_id=…` returns one entry per profile and invoice window, each with its lines and `selector_inputs`. Approved time and usage outside a contract are included in the entry of the profile that invoices them, once the invoice window has ended by `to`.
6. Post an entry's `selector_inputs` unchanged to `/invoices/preview`, then to `/invoices/generate`:

```json
{ "selector_inputs": [ /* from the billable-periods entry */ ] }
```

A selection that combines different billing profiles is refused with `400`. `meta.blocked_periods` of the billable-periods response lists periods missing from the billing schedule; they hold up the invoices of the same window until the schedule is rebuilt.

Steps 3 and 5 require `billing:read`; previewing and generating require the invoice permissions.

#### Billing Profile Contacts

After a merge, a target client may carry multiple billing profiles — one per absorbed source client. Each profile can have dedicated contacts designated as profile managers, who gain visibility into that profile's tickets from the client portal without affecting any other contact's access.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/clients/{id}/billing-profiles/{profileId}/contacts` | List contacts assigned as managers of a billing profile |
| `PUT` | `/clients/{id}/billing-profiles/{profileId}/contacts` | Replace the full contact list for a billing profile |

A contact designated as a profile manager with `can_view_profile_tickets: true` gains read access to tickets attributed to that billing profile. Clients that have only one billing profile do not require profile contact management and behave exactly as before.

#### Invoice Copy Recipients

People who get a copy (Cc) of invoice emails and payment receipts, besides the billing recipient the invoice is addressed to. The client has one list; a billing profile can have its own, or ask for no copies.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/clients/{id}/invoice-copy-recipients` | The client's own list |
| `PUT` | `/clients/{id}/invoice-copy-recipients` | Replace the client's whole list |
| `GET` | `/clients/{id}/billing-profiles/{profileId}/invoice-copy-recipients` | The profile's own list and its `no_copies` switch |
| `PUT` | `/clients/{id}/billing-profiles/{profileId}/invoice-copy-recipients` | Replace the profile's whole list and its `no_copies` switch |

A profile with an empty list and `no_copies: false` uses the client's list. The lists are client billing data: reading requires both `client:read` and `billing:read`, and changing requires both `client:update` and `billing:update`; a caller missing either gets `403 FORBIDDEN`.

#### Asset Procurement Fields

Assets carry `manufacturer`, `model`, `vendor_id`, `purchase_cost`, `purchase_cost_currency`, and `order_number`. `purchase_cost` is an integer in minor units (cents) paired with a 3-letter `purchase_cost_currency`. Existing RMM-managed assets were backfilled from their hardware data when the fields were introduced.

#### Asset Assignments

An asset can be assigned to a client contact to record who holds it. Every assign and unassign is kept as history, with `assigned_at`, `unassigned_at`, the acting users, a `source` (`manual`, `api`, `rmm`, `bundle`, `import`, `merge`, or `system`), and an optional `note`.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/assets/{id}/assignments` | List the asset's assignment history |

Requires `asset:read` and `ticket:read`. An asset in another tenant returns `404`. Assigning and unassigning are done in the AlgaPSA UI; the REST API is read-only for assignments.

#### Asset Statuses

Asset statuses are a tenant-managed registry rather than a fixed list. Each status has a `slug`, a display `label`, a `kind` (`deployable`, `pending`, `undeployable`, or `archived`), a `display_order`, and an `is_active` flag. Five built-in statuses are seeded for every tenant: `active`, `in_stock`, `maintenance`, `inactive`, and `retired`; their labels and order can be changed. `assets.status` stores the status slug. RMM sync sets a status only when it creates an asset (and `retired` when the device is deleted in the RMM), so a manually set status is not overwritten.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/asset-statuses` | List the tenant's statuses ordered by `display_order`. Pass `include_archived=true` to include archived statuses |

Requires `asset:read` and `ticket:read`. Statuses are created, edited, and archived in **Settings**; a status that is still used by assets cannot be archived.

#### Asset Groups (Bundles and Shared Workspaces)

An asset group belongs to one client and has a `kind`:
- `bundle` — devices that travel or are managed as a unit (for example, a laptop and its docking station).
- `shared_workspace` — devices at a shared location used by several contacts (for example, a reception desk).

An asset can be a member of only one group. Contacts are attached to a group with a role of `owner` or `user`.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/asset-groups?client_id={clientId}` | List a client's groups. `client_id` is required |
| `POST` | `/asset-groups` | Create a group. Body: `client_id`, `name`, `kind`, optional `location_id`, `description`, and `asset_ids` |
| `GET` | `/asset-groups/{id}` | Retrieve a group with its members and contacts |
| `PUT` | `/asset-groups/{id}` | Update `name`, `kind`, `location_id`, or `description` |
| `DELETE` | `/asset-groups/{id}` | Delete a group; member assets are not deleted |
| `POST` | `/asset-groups/{id}/members` | Add assets. Body: `asset_ids` (at least one) |
| `DELETE` | `/asset-groups/{id}/members?asset_id={assetId}` | Remove an asset from the group |
| `POST` | `/asset-groups/{id}/contacts` | Attach a contact. Body: `contact_name_id`, `role` (`owner` or `user`) |
| `DELETE` | `/asset-groups/{id}/contacts?contact_name_id={contactId}` | Detach a contact |

**Permissions:** list and get require `asset:read`; create requires `asset:create`; update and the member and contact routes require `asset:update`; delete requires `asset:delete`.

#### Time Periods

Time periods are the billing or pay windows that time sheets are filed against. The REST API lets you list, create, and manage these windows programmatically.

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/time-periods` | List all time periods for the tenant |
| `GET` | `/time-periods/current` | Return the period currently in effect; pass `?date=YYYY-MM-DD` to resolve a specific date instead of today |
| `GET` | `/time-periods/{id}` | Retrieve a single period |
| `POST` | `/time-periods` | Create a new period |
| `PUT` | `/time-periods/{id}` | Update a period's `start_date` or `end_date` |
| `DELETE` | `/time-periods/{id}` | Delete a period (only when it is open) |
| `POST` | `/time-periods/{id}/close` | Lock the period so no further time-sheet edits are accepted; subsequent `PUT` or `DELETE` return `409` |
| `POST` | `/time-periods/{id}/reopen` | Unlock a closed period to allow corrections |

**Key behaviors for `POST` and `PUT`:**
- `is_current` is **derived and read-only**. The period whose window contains today is automatically flagged `is_current: true` in responses. Sending `is_current` in a write body is silently ignored.
- Dates must be `YYYY-MM-DD`. Datetime strings (e.g. `2027-03-08T23:30:00Z`) are accepted and silently truncated to the calendar date as written (not converted to UTC). Invalid date strings and `start_date == end_date` return `400`.
- A period whose date range overlaps an existing period returns `409 Conflict`. Periods that share only a boundary day (touching but not overlapping) are allowed.
- `PUT` and `DELETE` on a closed period return `409` with the message `"Time period is closed; reopen it first"`.
- Unknown period IDs return `404`; malformed (non-UUID) IDs return `400`. `close` is idempotent.

**Permissions:** all time-period write endpoints require the `time_management` write permission.

#### Label Printing

Printable PDF labels can be generated for tickets, assets, and stock inventory units.

| Method | Path | Purpose |
|--------|------|-------|
| `POST` | `/api/labels/pdf` | Generate a PDF label batch for one or more records |

The route is session-authenticated (it lives under `/api`, not the API-key `/api/v1` namespace) and requires `Content-Type: application/json`. The request body is an object: `{ "labelClass"?, "labels": [{ "labelClass"?, "recordId": "<uuid>", "linkedAssetId"? }], "templateId"?, "templateCode"?, "layout"?, "overrides"? }`. `labelClass` is one of `ticket-work-tag`, `asset-identity`, `stock-unit-identity`, `staging-container`, or `rma-work-tag`; a top-level `labelClass` is the default for subjects that name none. Each subject prints one label, in request order, and a request carries 1 to 200 subjects. To print several copies of an asset label, repeat the subject: the asset label dialog sends each asset's copies next to each other (two per asset by default), so the copies print adjacent on the sheet. An optional `layout` field selects an n-up sheet format (e.g., a 2×5 Letter grid matching Avery 5163). Asset labels carry a QR code with the asset URL and, when the tag is printable ASCII, a Code 128 barcode of the asset tag. Printing never allocates or reserves asset numbers.

A subject whose record is unreadable is skipped and counted in the `X-Label-Skipped` response header; if no record in the request is readable, the response is `404 Not Found`. `X-Label-Count` reports the labels printed.

**Permissions:** `ticket:read` for ticket labels, `asset:read` for asset labels, and `inventory:read` for stock unit labels. All required permissions must be present for a mixed-type batch.

#### Document Attachments

Structured files can be attached to any AlgaPSA entity — tickets, assets, companies, and more — through a single write endpoint.

| Method | Path | Purpose |
|--------|------|-------|
| `POST` | `/api/v1/documents` | Create a document record and attach it to an entity |

The request body is JSON. Identify the target entity with `entity_type` (`ticket`, `project_task`, `client`, `contact`, or `asset`) and `entity_id` (UUID). Provide the document content in a `source` object of one of two shapes:

- `{ "type": "url", "url": "https://…" }` — AlgaPSA downloads the file and streams it into storage
- `{ "type": "base64", "content": "…" }` — base64-encoded content provided inline

`file_name` and `mime_type` are optional. `POST /api/v1/documents` does not accept multipart; a multipart upload to a ticket goes through `POST /api/v1/tickets/{id}/documents`, and to a project task through `POST /api/v1/projects/tasks/{taskId}/documents`.

**Project task documents.** Project tasks have their own document routes, mirroring the ticket ones, so API-key clients such as the mobile app can list, upload and preview a task's files:

| Method | Path | Purpose |
|--------|------|-------|
| `GET` | `/api/v1/projects/tasks/{taskId}/documents` | List the documents attached to the task |
| `POST` | `/api/v1/projects/tasks/{taskId}/documents` | Upload a file (`multipart/form-data`, `file` field) and attach it to the task |
| `GET` | `/api/v1/projects/tasks/{taskId}/documents/{documentId}` | Download the original file |
| `GET` | `/api/v1/projects/tasks/{taskId}/documents/{documentId}/thumbnail` | Thumbnail image variant |
| `GET` | `/api/v1/projects/tasks/{taskId}/documents/{documentId}/preview` | Preview-sized image variant |

- Reading (list, download, thumbnail, preview) requires `project:read` and `document:read`; uploading requires `project:update` and `document:create`. Every route also requires record-level access to the task's parent project; a document that is not attached to the task returns `404`.
- Uploads run through the shared `attachDocument` core (target `project_task`), so storage limits and document policies are the same as for other attachments. The route does not read `is_client_visible`: files uploaded here are always internal. Use `POST /api/v1/documents` with `is_client_visible: true` for a client-visible task document.
- Listing and file metadata go through the shared document read authorization, and thumbnail/preview generation shares `documentVariant.ts` with the ticket document routes.

**Client visibility:** documents attached through the API are internal-only by default. The optional boolean `is_client_visible` (default `false`) lets the caller make the document visible in the client portal. It is accepted in the `POST /api/v1/documents` JSON body, as a multipart form field on `POST /api/v1/tickets/{id}/documents` (the strings `true`/`false`; absent or empty means `false`), and on the `attach_file` MCP tool.

- Only `ticket`, `project_task`, and `client` targets support `true`; no client portal page shows contact or asset documents, so `true` on a `contact` or `asset` target returns `400`.
- `true` also requires `document:update`, the same rule the UI's visibility toggle applies, in addition to `document:create` and the target's update permission. Without it the request returns `403`.
- A non-boolean value returns `400` (`AttachFileInputError` in MCP).
- Both checks run in the shared `attachDocument` core before the upload to storage, so a refused request leaves no storage object.
- A comment-attachment draft on the ticket multipart route is always client-visible; an explicit `false` does not override it.
- The created document in the response carries the resulting `is_client_visible`.

**Size limits:** every file is held to the default storage provider's per-file limit (`maxFileSize`, 500 MiB by default; see [file_storage_system.md](../architecture/file_storage_system.md#upload-size-limit)).

- A `url` source streams, so it can reach the per-file limit. The download is cut off past the limit (`413 PAYLOAD_TOO_LARGE`). Each connection attempt has a 15 s timeout and the whole download a 10 min budget; a timed-out download returns `400`.
- A `base64` source is buffered, so it is capped at 25 MiB of decoded bytes (`MAX_BASE64_SOURCE_BYTES`, or the per-file limit if lower). The request is bounded on its `Content-Length` before the body is read: no `Content-Length` returns `411 LENGTH_REQUIRED`; a body past the encoded cap (plus a small envelope allowance) returns `413 PAYLOAD_TOO_LARGE`. The decoded bytes are then checked exactly.
- Ticket multipart uploads (`POST /api/v1/tickets/{id}/documents`) are bounded the same way before the form is parsed: `411` without a numeric `Content-Length`, `413` past the smaller of the 100 MiB proxy body cap and the per-file limit plus a 64 KiB envelope. The file part is then streamed into storage.

Size errors name the limit that applied and point to the `url` source or the upload-session API (`/api/documents/uploads`) for larger files.

Creating an upload session (`POST /api/documents/uploads`) sends file metadata only, so its JSON body is limited to 16 KiB. The body is read against the cap before it is parsed or any upload permission is checked: a declared or actual body over 16 KiB returns `413 PAYLOAD_TOO_LARGE` with `error.limit` (`16384`), and a malformed `Content-Length` or invalid JSON returns `400 INVALID_REQUEST`. A small body without `Content-Length` is accepted. Clients that pad the request with large unknown fields must drop them. File size limits and chunk uploads (`PUT /api/documents/uploads/:id`) are unchanged; see [file_storage_system.md](../architecture/file_storage_system.md).

**Download host allowlist:** when using a `url` source, the hostname must appear in the tenant's **Allowed download hosts** list under **Settings → MCP Server → Allowed download hosts**. A URL on an unlisted host, including one reached through a redirect, is rejected with `400` and the error code `FETCH_HOST_NOT_ALLOWED`. The allowlist is not checked for `base64` sources.

**Permissions:** requires `document:create` plus the write permission for the entity type being attached to (e.g. `ticket:update` for a ticket attachment).

### Enterprise Edition APIs
- **Tenant Provisioning API:** Enables partner-driven tenant management. See [tenant_provisioning_api.md](tenant_provisioning_api.md) for details.
- **Hudu Integration Status:** `GET /api/integrations/hudu` returns connection health for the tenant's Hudu integration: `status`, `baseUrl`, `connectedAt`, `lastSyncedAt`, and `passwordAccess` (whether the Hudu API key can reach the password endpoints). Connection setup, company mapping, and asset layout mapping are configured through the AlgaPSA UI at **Settings → Integrations → Hudu**, not via REST. Requires the `system_settings` read permission; available on EE deployments with the Hudu feature enabled. See [hudu.md](../integrations/hudu.md) for the full admin guide.
- **Appliance Console API (EE only):** Manages on-premise appliance installations. Nine Minds operators only: the `x-api-key` must belong to the master billing tenant, and the key's owner must hold the `system_settings` update permission. Anything else gets `403`. Endpoints under `/api/v1/appliance-installs`:

  | Method | Path | Purpose |
  |--------|------|--------|
  | `GET`, `POST` | `/` | List appliance installs; create an appliance tenant |
  | `GET`, `POST` | `/{tenantId}` | Retrieve one install; update it (`{ "__method": "PATCH", ... }`) |
  | `GET` | `/{tenantId}/billing`, `/{tenantId}/audit` | Subscription state; operator action history |
  | `POST` | `/{tenantId}/{action}` | `extend-pro`, `entitlement`, `status`, `revoke`, `pause-billing`, `resume-billing`, `airgap-key`, `reissue-install-code`, `reissue-activation-code` |
  | `POST` | `/{tenantId}/appliances/{applianceId}/revoke` | Revoke one appliance's credential |
  | `GET` | `/workflows/{workflowId}` | Poll an action started by one of the `POST`s above (they return `202`) |
  | `POST` | `/access` | Log that an operator opened the console |

  Community Edition deployments respond with `403` and the edition-gate body.

## 7. Development Guidelines

### Edition-Specific Considerations
- CE APIs should focus on core functionality
- EE APIs can depend on CE components but not vice versa
- Use feature flags for edition-specific functionality
- Test both editions during development
- Document edition requirements clearly

### General Guidelines
### Integration with Actions System
- APIs should leverage existing server actions where possible
- Standardized error mapping to HTTP responses
- Consistent business logic processing

### Logging and Monitoring
- Request details and error logging
- Performance monitoring
- Error rate tracking
- Audit trail maintenance

### Testing Requirements
- Unit tests for validation and business logic
- Integration tests for API endpoints
- Authentication/authorization test cases
- Error handling verification

### Documentation Standards
- API specifications should include:
  - Endpoint descriptions
  - Request/response schemas
  - Authentication requirements
  - Example requests/responses
  - Error scenarios and handling

## 8. Future Considerations
- **API Documentation:** OpenAPI/Swagger integration
- **Webhook Support:** For asynchronous operations
- **Rate Limiting:** Request throttling implementation
- **Versioning Strategy:** API versioning guidelines
- **Security Reviews:** Regular security assessment and updates

## 9. Conclusion
This architecture provides a foundation for building secure, maintainable, and extensible APIs across both Community and Enterprise editions. It emphasizes security through robust authentication and authorization, maintainability through consistent patterns and documentation, and extensibility through modular design and standardized interfaces. The edition-based segmentation ensures that advanced features are properly isolated while maintaining a cohesive development experience.
