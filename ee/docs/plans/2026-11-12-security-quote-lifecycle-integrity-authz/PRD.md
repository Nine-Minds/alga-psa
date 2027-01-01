# PRD - Enforce quote lifecycle, ownership, approval and projection rules across quote actions and the quote API

- Slug: `2026-11-12-security-quote-lifecycle-integrity-authz`
- Date: `2026-11-12`
- Status: Draft
- Source: 16 security follow-up cards (see "Source cards"); verbatim copies in `source-findings.md`
- Standards: `docs/AI_coding_standards.md`

## Summary

One consolidated security project for the quote subsystem. Quotes are mutated through three doors that each re-implement a slice of the rules: the MSP server actions (`packages/billing/src/actions/quoteActions.ts`), the REST API (`ApiQuoteController` + `QuoteService`), and the workflow runtime (`shared/workflow/runtime/actions/businessOperations/crm.ts`). The doors disagree about who may mutate, which statuses may be mutated, which transitions need approval, which fields a caller may set, and what a response may contain. The public (bearer-link) quote view adds a fourth surface that reads live data and decides visibility from the quote status.

The fix is not 16 point patches. It is a small set of shared mechanisms that every door calls, so the next door cannot drift:

1. A **quote action guard** (principal class + RBAC + record-level bundle evaluation for the *actual* action, fail-closed).
2. A **quote lifecycle command service** (one place for status transitions, approval setting, transition permission, self-approval, link disposition, audit, events).
3. A **quote mutability rule** enforced in the write core (quote items and quote header), not in each caller.
4. A **quote projection registry** (sensitive-field aliases, nested item projection) used by REST and by the actions, and applied to every mutation response.
5. **Immutable signed content**: a decision-time snapshot that accepted/rejected public views and signed PDFs are served from.
6. **Link and relationship commands**: link disposition as a transition side effect, one-live-link-per-recipient enforced by the database, and one opportunity link/unlink command.

## Problem

Each source card is a judgment with evidence (not proof). Grouped by failure family:

**A. Authorization decided from the wrong action, the wrong principal, or a failed lookup**
- Mutations are authorized with a `read` bundle decision (`assertQuoteReadAllowedForMutation`, REST `assertQuoteReadAllowed`, workflow `authorizeQuoteRead`), so published `update`/`delete` bundle rules are never consulted (F016, F011).
- The bundle-rule lookup swallows every error into "no rules", which the provider reads as unrestricted: read/list/mutation scope and redaction fail open (F001).
- MSP-authoring actions (`updateQuote`, `addQuoteItem`, `updateQuoteItem`, `removeQuoteItem`, `reorderQuoteItems`) do not reject client principals, and client-portal Client Admin holds client-side `billing:update`, so a portal user can rewrite issued quote prices and then accept (F012).
- REST `convert` checks `billing:update` only and read-authorizes the record; the action requires create+update; conversion creates contracts/invoices (F011).
- `QuoteService.update` accepts `opportunity_id` with no `opportunities:update`, existence or same-client check (F013).

**B. Lifecycle transitions reachable without their own gate**
- REST `send` publishes a draft without the tenant approval setting or `approved` state; the UI send requires it (F010, F014). The UI generic `updateQuote` accepts `status` (including `approved`, `sent`) and audit actor fields, bypassing `quotes:approve` and self-approval (F015). (REST generic PUT already rejects `status`; see SCRATCHPAD.)
- `created_by` is caller-controllable on create and update, and the self-approval check only blocks when the owner is a string equal to the actor, so `created_by: null` turns a real self-approval into a non-self one (F006).
- Archive does not revoke access links, and the link resolver and public routes decide visibility by "not draft/template" rather than an allow-list, so an archived (rejected) quote stays readable by bearer token (F005).
- Item create/update/delete/reorder never check the parent quote status, so accepted quote lines can be changed before conversion (F009).

**C. Integrity of signed and shared content**
- A decision stores only a hash of the public view; the accepted page re-renders from live rows (items, tax, `client_locations`), so a user with only `client:update` can change the address on an already-signed quote (F008).
- Concurrent resends can each revoke-then-mint and leave two live links for one recipient; the schema only enforces token-hash uniqueness (F007).
- UI item actions accept any tenant `location_id` (REST checks client ownership), and render-time location resolution is by UUID only, disclosing another client's address (F002).

**D. Response and redaction gaps**
- Quote projection has no alias from `internal_cost` to `quote_items.cost`, so the Finance Reviewer bundle's redaction does not hide item cost; the action path only deletes top-level keys (F003).
- Mutation endpoints (`archive` and every other command/CRUD response) return the raw service result and bypass the read decision's `redactedFields` (F004).

## Goals

1. Every quote mutation, through any door, authorizes the actual action against the actual record, for an allowed principal class, failing closed when authorization inputs are unavailable.
2. Every lifecycle transition goes through one command that owns approval setting, transition permission, self-approval, state constraints, link disposition, audit actor and events. Generic update DTOs cannot carry lifecycle, provenance or relationship fields.
3. Quote content is mutable only in explicitly editable states; accepted/decided content is immutable and served from a decision-time snapshot.
4. External access links are revoked by lifecycle transitions and resolved by an allow-list of externally viewable statuses; at most one live link per quote and recipient, enforced by the database.
5. Quote-item locations must belong to the quote's client (tenant + client_id), enforced at the write boundary for every door, with render-time defense in depth.
6. Every quote response (reads, mutations, items, previews) is serialized through one projection that honors `redactedFields`, including cost data in nested items.
7. Each of the 16 findings is closed with a failing-without-the-fix regression test, or with pinned code evidence that it is not real.

## Non-goals

- Redesigning the authorization kernel, bundle templates, RBAC catalog, or the quote UI. (Kernel-level fail-closed providers and the shared workflow authorization adapter are owned by `2026-11-12-security-authz-kernel-and-workflow-fail-closed`; this plan consumes them. See "Ordering".)
- New quote product features (new statuses, new approval flows, new client-facing pages).
- Observability, metrics, rollout flags.
- Findings outside the 16 listed; note them in the scratchpad if met.

## Users and primary flows

- MSP users with `billing:*` permissions (Finance, Admin) creating, editing, approving, sending, converting quotes through the UI.
- API-key principals (Finance integrations) using `/api/v1/quotes/*`.
- Workflow runs acting as their publisher using the `crm.*quote*` actions.
- Client-portal users (including Client Admin) who view, select optional items on, and accept/reject quotes. They must not author quotes.
- External recipients using bearer review links to view and decide a quote.

No new flows. Existing legitimate flows must keep working (see "Risks").

## Shared mechanism / pattern

### 1. Quote action guard (`authorizeQuoteAction`)

One module (billing package, importable by server REST and workflow) exposing a single entry point:

`authorizeQuoteAction({ principal, tenant, quoteRecord, action, trx })` -> `{ allowed, redactedFields, subject }` (throws on lookup failure).

- **Principal class**: MSP-authoring actions (update, item mutations, lifecycle, conversion, revisions) require an internal/service principal; client principals are rejected up front (same shape as the existing `user_type === 'client'` checks in `sendQuote`/`submitQuoteForApproval`). The only client-principal quote mutations are the narrowly scoped portal actions (optional-item selection, accept/reject), which keep their own checks.
- **RBAC**: coarse permission per action (`billing:read|create|update|delete`, `quotes:approve`).
- **Record-level**: evaluates read **and** the actual action (`update`, `delete`, `create`, `approve`) against the bundle rules, so action-specific rules are consulted. Uses `authorizeApiResourceAction` (server) / the kernel `action` field.
- **Fail closed**: bundle-rule lookup errors propagate; no `catch { return [] }`. Uses the shared fail-closed bundle provider from the kernel plan when available, otherwise a single local factory that replaces `createQuoteAuthorizationKernel` and is also used by the workflow runtime.
- **List**: one decision per record, reused for both filtering and redaction; a denied/unavailable redaction-phase decision never returns the row.

Callers: every quote action, every REST quote handler, every workflow quote action. A contract test asserts that no quote mutation entry point calls a read-only guard.

### 2. Quote lifecycle command service

One service (billing package, `quoteLifecycleCommands`) with commands `submitForApproval`, `approve`, `requestChanges`, `send`/`resend`, `cancel`, `archive`, `markAccepted`, `convert`. Each command, in one transaction:

1. locks and reloads the quote row; rejects templates;
2. checks the transition table (`shared/lib/quotes/quoteStatusTransitions.ts`) from the locked state;
3. checks transition-specific permission (e.g. `quotes:approve`), self-approval (via `isSelfApprovalBlocked`), and the tenant approval setting (`approvalRequired` => `send` requires `approved`);
4. applies the transition through `Quote.update`/`updateIfStatus`, stamping the actor from the authenticated principal;
5. runs link disposition (cancelled, expired, archived, superseded revoke every access link; see 5);
6. writes the audit activity and emits lifecycle events/hooks.

REST `QuoteService.*` and the server actions become thin adapters over these commands. Generic update DTOs (action `updateQuoteSchema`, REST `updateQuoteApiSchema`) drop `status`, lifecycle timestamps (`*_at`), `converted_*_id`, `created_by`, `updated_by`, `opportunity_id`. Create DTOs drop `created_by`; creation provenance is always stamped from the actor. Quote `created_by` is immutable in `Quote.update` regardless of input. Ownership transfer, if ever needed, is its own explicitly authorized command (not built here unless a caller is found).

### 3. Quote mutability rule

A single constant (alongside the transition table) names the statuses in which quote header and item content may change. It is enforced in the **write core** (`QuoteItem.create/update/delete/reorder`, `Quote.update` for content fields) after locking the parent quote row in the same transaction, so REST, actions, copy/duplicate/template flows and workflows all inherit it. `accepted`, `converted`, `rejected`, `expired`, `cancelled`, `superseded`, `archived` are never editable. Intentional revision goes through `createQuoteRevision`/request-changes, which transitions state and invalidates any prior acceptance or approval. The workflow action already restricts item edits to `draft`; the shared rule reconciles it with the UI editor (see Open Questions for non-draft pre-acceptance states).

Quote-item location invariant lives in the same write core: load the quote's client, require every non-null `location_id` to have the same tenant and `client_id`; revalidate existing items when a quote's `client_id` changes (reject the change or null the stale locations, per Open Questions). REST's `assertItemLocationsBelongToClient` becomes a thin mapping to a `ValidationError`.

### 4. Quote projection registry

One shared definition of quote sensitive fields (the `DEFINITIONS.quote` entry plus cost aliases) maps `internal_cost` to `cost`, `quote_items.cost`, `cost_currency`, and `margin` to its inputs (cost, unit_price, net_amount and any derived margin field). It is used by `projectApiRecord('quote', ...)` in REST and by the action-side `applyQuoteRedactions` (which today only deletes top-level keys and must project nested `quote_items`). A controller helper `projectQuoteMutationResponse` re-evaluates read authorization on the **resulting** record and serializes through the registry for every quote mutation response (create, update, archive, approve, send, resend, cancel, submit, request-changes, revision, remind, convert result, item add/update/reorder). If the post-mutation read decision is denied, return a minimal acknowledgement (no record body).

### 5. External links and signed content

- **Link disposition is a lifecycle side effect.** `Quote.update`/`updateIfStatus` (and the command service) revoke every access link on transition to `cancelled`, `expired`, `archived`, `superseded`. Accepted/rejected/converted keep read-only links by design.
- **Resolver allow-list.** `QuoteAccessLinks.resolve` and the public view/PDF routes allow only an explicit set of externally viewable statuses (`sent`, `accepted`, `rejected`, `converted`); every other status, including future ones, fails closed. Templates and drafts stay excluded.
- **One live link per quote+recipient.** Serialize replacement by locking the quote row (or a recipient-keyed authority) before revoke+mint, add a partial unique index on `(tenant, quote_id, lower(recipient_email)) WHERE revoked_at IS NULL`, and retry the transaction on unique conflict.
- **Decision-time snapshot.** In the decision transaction, persist an immutable, versioned snapshot of the complete public quote projection (items, tax, locations, totals, signer-visible terms) with an id and hash; bind the `quote_decisions` row to the snapshot id and hash. Serve accepted/rejected public views and signed PDFs from the snapshot only. Later edits to quote, items, tax or `client_locations` create a new revision rather than mutating the signed representation. The existing `content_fingerprint` check on submit is retained.

### 6. Opportunity link command

`opportunity_id` is removed from generic quote create/update DTOs on REST and actions. A shared link/unlink command (extending `OpportunityService.linkQuote`) requires `opportunities:update`, locks and loads both records in the tenant, enforces equal client IDs, unwinds evidence and accepted-value contributions from any previous link (`recomputeAcceptedQuoteValues` for the old opportunity), then applies the new link and lifecycle hooks (`onQuoteSent`/`onQuoteAccepted`) atomically. Used by the REST opportunity endpoint, a server action, and quote create when a link is requested.

### 7. Conversion authorizer

`authorizeQuoteConversion` is the quote action guard specialised for conversion: requires `billing:read`, `billing:create`, `billing:update`, rejects client principals, and evaluates the quote against `action: 'update'` bundle rules before invoking any conversion service. Used by REST `convert`, the convert actions, and `crm.convert_quote`. `conversionPreview` stays read-authorized.

## Per-area fix approach

### Authorization kernel use (F001, F016, F011, F012)
- Delete the `try/catch -> []` in `createQuoteAuthorizationKernel`; use the shared fail-closed provider or the single local factory. Mutation helpers evaluate the real action; `assertQuoteReadAllowedForMutation` is replaced by `authorizeQuoteAction(action)`.
- `listQuotes`: evaluate once per record; filter and redact from the same decision; drop the row if the redaction-phase decision is denied or throws.
- REST: replace `assertQuoteReadAllowed` in update/delete/items/lifecycle/revision/convert with the guard (read + actual action). Add the client-principal rejection to every MSP-authoring action.
- Workflow: `getAuthorizedQuoteForMutation` takes the mutation action; its bundle lookup stops swallowing errors (coordinate with the kernel plan's shared workflow adapter).

### Lifecycle (F005, F009, F010, F014, F015, F006)
- Route `send`/`approve`/`cancel`/`archive`/`submit`/`requestChanges`/`markAccepted`/`convert` through the command service. REST `send` and UI `sendQuote` become the same command; `approvalRequired` is read inside the transaction.
- Strip lifecycle/provenance fields from generic DTOs; `Quote.update` ignores `created_by`.
- Archive revokes links; resolver and routes use the allow-list.
- Enforce the mutability rule in the item/header write core.

### Integrity (F002, F007, F008)
- Location invariant at the write core + render-time scoping to the quote's client + revalidation on client change.
- Replacement-link serialization + partial unique index + retry.
- Decision snapshot (new table or columns on `quote_decisions`), snapshot-backed public view and PDF.

### Projection (F003, F004)
- Cost aliases in the shared registry; nested item projection in the action path.
- `projectQuoteMutationResponse` on every REST quote mutation handler.

### Relationships (F013)
- Remove `opportunity_id` from generic DTOs; shared link/unlink command.

## Data / API / Integrations

- **Migrations (two):**
  1. Partial unique index on `quote_access_links (tenant, quote_id, lower(recipient_email)) WHERE revoked_at IS NULL`. Before creating it, revoke older duplicate live links per key (keep the newest) in the migration; apply Citus guidance: stale pre-distribution rows can fail `CREATE UNIQUE INDEX` (see `citus-migration-gotchas`), tenant leads the index key, `transaction: false` if distribution calls are involved.
  2. Decision snapshot storage: a tenant-distributed `quote_decision_snapshots` table (tenant, snapshot_id, quote_id, decision_id, version, content jsonb, content_hash, created_at; PK leads with tenant; composite FK to quote_decisions) or equivalent columns on `quote_decisions`. Backfill is best-effort: existing decisions without a snapshot keep the live view behind a `legacy` flag until backfilled; do not fabricate a snapshot for them silently.
- **API behavior changes:** generic quote `PUT`/action update reject lifecycle/provenance/relationship keys (400 for REST via `.strict()`, validation error for actions); mutation responses are projected; `convert` additionally requires `billing:create` (403 otherwise); `send` returns 409/403 when approval is required and the quote is not `approved`.
- **Public routes:** `/api/quote/[token]` view and `/pdf` serve snapshot content for decided quotes; non-allow-listed statuses return the same opaque failure as an unknown token.
- **Currency/IDs:** no currency handling changes. No raw IDs are added to tables or UI.

## Security / Permissions

Defined above. Summary of permission matrix after the fix:

| Operation | Principal | Permissions | Record-level |
|---|---|---|---|
| read/list/get | MSP or API | `billing:read` | read decision, redactions applied to every response |
| update/items/revision/archive/cancel/submit | MSP (not client) | `billing:update` | read + update decision |
| delete | MSP (not client) | `billing:delete` | read + delete decision |
| send/resend/remind | MSP (not client) | `billing:update` (+ approval setting) | read + update decision |
| approve/request changes | MSP (not client) | `quotes:approve` + self-approval guard | read + approve decision |
| convert | MSP (not client) | `billing:read` + `create` + `update` | read + update decision |
| link opportunity | MSP | `billing:update` + `opportunities:update` | both records, same client |

## Risks, ordering and rollout

- **Ordering.** (1) Guard + fail-closed + client-principal rejection (F001, F012, F016, F011 authz). (2) Strip lifecycle/provenance fields and route transitions through commands (F006, F010, F014, F015, F013 DTO part). (3) Mutability rule (F009). (4) Link disposition + allow-list (F005). (5) Projection registry + mutation responses (F003, F004). (6) Location invariant (F002). (7) Link uniqueness migration (F007). (8) Snapshot migration + snapshot-backed views (F008). Steps 7 and 8 need migrations and are last; each earlier step is independently shippable. Coordinate with `2026-11-12-security-authz-kernel-and-workflow-fail-closed` (shared fail-closed provider, workflow adapter) and `2026-11-12-security-api-key-principal-scope-propagation` (API-key subject on the REST guard); do not build a second fail-closed provider if theirs has landed.
- **What could break legitimate callers.** (a) Integrations that send `status` or `created_by` in update bodies will now get 400; document in release notes. (b) Integrations that call `send` while approval is required and the quote is a draft now get an error; that is the intent. (c) API keys with `billing:update` but not `billing:create` lose `convert`; intended. (d) Editing content in `sent`/`pending_approval`/`approved` states may be used by the editor today; decide the editable set deliberately (Open Questions) rather than defaulting to draft-only and breaking the editor. (e) Archived-quote links stop working; links on rejected quotes keep working until archive. (f) Public views of decisions made before the snapshot migration use the live view (flagged) until backfilled.
- **Data risk.** Two migrations; run both against a Citus-shaped test database. The unique index dedupe must not revoke links the recipient is using: keep the newest live link per key.
- **No runtime flags.** Fixes are fail-closed corrections, not behavior options.

## Open questions

1. Editable statuses beyond `draft`: which of `pending_approval`, `approved`, `sent` does the quote editor allow content edits in today? Default: draft only, and `request changes`/revision for the rest, unless the editor and tests show otherwise; any permitted non-draft edit must invalidate approval and be protected by the existing `sent` fingerprint check.
2. Client change on a quote that has located items: reject the change, or null the now-foreign locations? Default: reject with a clear validation error.
3. Snapshot storage shape: separate table vs columns on `quote_decisions`; and whether signed-PDF rendering can consume a snapshot directly (PDF service currently loads by quote id) or needs a snapshot-to-view-model adapter.
4. Where the shared quote projection registry lives so both `server` (REST) and `packages/billing` (actions) can import it without a feature-to-feature import cycle (likely `packages/authorization` or a small shared module).
5. Does any caller legitimately transfer quote ownership? If none, no ownership command is built.

## Acceptance criteria (definition of done)

1. For each of the 16 findings in `features.json`, either a regression test that fails without the fix and passes with it, or a recorded refutation with `file:line` evidence on current main (`verifyFirst` features must be re-confirmed first).
2. No quote mutation entry point (action, REST handler, workflow action) authorizes with a read-only decision; a contract test enforces this.
3. A bundle-rule lookup failure never returns a quote, a quote list row, or permits a mutation.
4. A client-portal principal (including Client Admin) cannot call any MSP quote-authoring action; portal optional-item selection and accept/reject still work.
5. REST `send`, UI `sendQuote` and `updateQuote` cannot publish a draft when approval is required; no generic update accepts `status`, lifecycle timestamps, `created_by`/`updated_by`, conversion ids or `opportunity_id`.
6. Item create/update/delete/reorder on an accepted (or any non-editable) quote fails through REST, actions and workflows.
7. Archiving a quote revokes all its access links in the same transaction; the resolver and public view/PDF return the opaque failure for any non-allow-listed status.
8. Two concurrent resends to one recipient leave exactly one live link; the unique index rejects a second.
9. After acceptance, changing `client_locations`, items or tax does not change the accepted public view or signed PDF.
10. A Finance Reviewer response (REST and action path) contains no `cost`/`cost_currency` or cost-derived margin on the quote or nested items; archive and every other mutation response honors `redactedFields`.
11. REST `convert` without `billing:create`, for a client principal, or for a quote outside the caller's `update` bundle scope is denied; preview remains read-authorized.
12. Linking an opportunity requires `opportunities:update`, same client, and unwinds the previous link's evidence/values.

## Source cards

| Card id | Original title | Original PR |
|---|---|---|
| `de4e55e2-031f-5d91-b23d-afda88a47ea2` | Security: authz in createQuoteAuthorizationKernel | #4280 |
| `caeea95a-2eec-56a8-a1aa-57e4a06d0570` | Security: authz in addQuoteItem | #4245 |
| `ec83750c-555f-5522-a130-e1e64d3c08c6` | Security: secrets in DEFINITIONS.quote | #4245 |
| `b8cd712f-1a20-5b1f-991e-337e9b6e0e48` | Security: authz in archive (ApiQuoteController) | #4245 |
| `0e4c8e9d-8c1e-5967-88f0-b8edb967b512` | Security: authz in archive (QuoteService) | #4245 |
| `2bd73714-b4de-5147-95c0-7568eae1be30` | Security: authz in createQuoteBaseSchema | #4041 |
| `c040bf4b-7b8d-50ae-bd11-1db9cf9bbdc0` | Security: authz in deliverQuoteEmails | #4073 |
| `b7517274-4030-592e-8613-6064a2bee5ab` | Security: authz in submitInTransaction | #4073 |
| `c60c8279-9b57-5356-a841-17d853e29d0d` | Security: authz in updateItem | #4237 |
| `edbc6e91-ea89-53c1-a20e-b4b333e4e8c7` | Security: authz in QuoteService.send | #4234 |
| `0b23f4e6-6308-51be-a3f2-01883101af0b` | Security: authz in convert | #4230 |
| `7de9beb4-67d9-569f-9491-f2e2947385f8` | Security: authz in updateQuoteItem | #4060 |
| `c68c8c7b-3b87-54fc-939e-a0fdb02a90c5` | Security: authz in update (QuoteService) | #4220 |
| `e48bf14a-ea0a-5466-a04b-d7450ab3e36e` | Security: authz in send | #4211 |
| `65026cea-6800-5d0a-b242-d4ecc8c49b9f` | Security: authz in updateQuote | #4211 |
| `7743b9d7-5728-5f3b-9c46-870e391e42f2` | Security: authz in update (ApiQuoteController) | #4023 |

Every finding is a judgment with evidence, not proof. The implementer confirms each by reading the code at the cited location on current main, then either fixes it and adds a regression test that fails without the fix, or records why it is not real (with `file:line` evidence) so the reviewer can judge. Findings are never dropped because they look fixed: `verifyFirst` features are re-confirmed and closed with evidence.
