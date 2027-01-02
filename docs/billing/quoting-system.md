# Quoting System

The Quoting System enables MSPs to create, send, and manage pricing proposals for clients directly within AlgaPSA. Quotes integrate with the existing billing infrastructure — service catalog, tax, discounts, document templates, PDF generation, email, and client portal — and can be converted into contracts and/or invoices upon acceptance.

## Table of Contents

1. [Overview](#overview)
2. [Quote Lifecycle](#quote-lifecycle)
3. [Data Model](#data-model)
4. [Line Items](#line-items)
5. [Tax and Discounts](#tax-and-discounts)
6. [Totals Calculation](#totals-calculation)
7. [Versioning](#versioning)
8. [Document Templates and PDF Generation](#document-templates-and-pdf-generation)
9. [Email Sending](#email-sending)
10. [Client Portal](#client-portal)
11. [Conversion Workflows](#conversion-workflows)
12. [Approval Workflow](#approval-workflow)
13. [Quote Templates](#quote-templates)
14. [Auto-Expiration](#auto-expiration)
15. [Permissions and Security](#permissions-and-security)
16. [Feature Flags](#feature-flags)
17. [Key Files](#key-files)

---

## Overview

Quotes are pre-sale pricing proposals that MSPs create for clients. A quote contains line items (from the service catalog or custom entries), optional items the client can toggle, discounts, and tax calculations. Once accepted by the client, a quote can be converted into contracts (for recurring services) and invoices (for one-time charges).

Key capabilities:
- Full CRUD with tenant isolation
- Sequential numbering (`QUO-0001`, `QUO-0002`, …) via `SharedNumberingService`; configure prefix and format under **Settings > Billing > Numbering**
- Status-driven lifecycle with enforced transitions
- Reusable business templates (predefined line item configurations)
- Professional PDF generation using the shared AST template engine
- Client portal integration for self-service review and acceptance
- Atomic conversion to contracts and/or invoices
- Optional internal approval workflow (configurable per tenant)
- Activity audit trail on all state changes

---

## Quote Lifecycle

Quotes follow a status-driven lifecycle with enforced transitions.

### Statuses

| Status | Description |
|--------|-------------|
| `draft` | Being composed, not yet visible to client |
| `pending_approval` | Submitted for internal approval (optional workflow) |
| `approved` | Approved internally, ready to send |
| `sent` | Delivered to client, awaiting response |
| `accepted` | Client accepted the proposal |
| `rejected` | Client declined the proposal |
| `expired` | Past `valid_until` date without response |
| `converted` | Successfully converted to contract/invoice |
| `cancelled` | Manually cancelled by MSP |
| `superseded` | Replaced by a newer revision |

### Status Transitions

```
draft ──────────► sent (if approval disabled)
draft ──────────► pending_approval ──► approved ──► sent (if approval enabled)
draft ──────────► cancelled
sent ───────────► accepted / rejected / expired / cancelled
accepted ───────► converted
sent/rejected ──► superseded (when a new revision is created)
```

### Auto-Expiration

Quotes with status `sent` are automatically expired when `valid_until < today`:
- **On access**: checked every time a quote is fetched via `getById`
- **Background job**: scheduled job bulk-expires quotes across all tenants

---

## Data Model

### `quotes` Table

Primary entity table with Citus-compatible composite keys.

| Column | Type | Description |
|--------|------|-------------|
| `tenant` | UUID | Tenant isolation key |
| `quote_id` | UUID | Primary identifier |
| `quote_number` | TEXT | Human-readable number (QUO-0001) |
| `client_id` | UUID | Associated client |
| `contact_id` | UUID | Primary contact |
| `title` | TEXT | Quote title |
| `description` | TEXT | Scope of work / description |
| `status` | TEXT | Current lifecycle status |
| `is_template` | BOOLEAN | If true, this is a reusable business template |
| `quote_date` | DATE | Date of the quote |
| `valid_until` | DATE | Expiration date |
| `subtotal` | BIGINT | Sum of line item amounts (cents) |
| `discount_total` | BIGINT | Sum of discount amounts (cents) |
| `tax` | BIGINT | Sum of tax amounts (cents) |
| `total_amount` | BIGINT | Final total (cents) |
| `currency_code` | TEXT | Currency (defaults to tenant currency) |
| `po_number` | TEXT | Client PO reference |
| `internal_notes` | TEXT | Internal notes (not visible to client) |
| `client_notes` | TEXT | Client-facing notes |
| `terms_and_conditions` | TEXT | T&C text |
| `version` | INT | Version number (1-based) |
| `parent_quote_id` | UUID | Links revision chain |
| `opportunity_id` | UUID | Optional CRM link |
| `sent_at` | TIMESTAMP | When first sent |
| `accepted_at` | TIMESTAMP | When accepted |
| `accepted_by` | UUID | Portal user who accepted |
| `rejected_at` | TIMESTAMP | When rejected |
| `rejection_reason` | TEXT | Client's rejection comment |
| `viewed_at` | TIMESTAMP | When client first viewed |
| `converted_contract_id` | UUID | Link to converted contract |
| `converted_invoice_id` | UUID | Link to converted invoice |
| `template_id` | UUID | Document template override |

Indexes: `(tenant, client_id)`, `(tenant, status)`, `(tenant, quote_number)`, `(tenant, parent_quote_id)`

### `quote_items` Table

Line items modeled on `invoice_charges` with quote-specific fields.

| Column | Type | Description |
|--------|------|-------------|
| `tenant` | UUID | Tenant isolation key |
| `quote_item_id` | UUID | Primary identifier |
| `quote_id` | UUID | Parent quote |
| `service_id` | UUID | Service catalog reference (nullable for custom items) |
| `service_name` | TEXT | Denormalized service name |
| `service_sku` | TEXT | Denormalized SKU |
| `description` | TEXT | Line item description |
| `quantity` | BIGINT | Item quantity |
| `unit_price` | BIGINT | Price per unit (cents) |
| `total_price` | BIGINT | quantity * unit_price (cents) |
| `unit_of_measure` | TEXT | e.g., "hour", "user", "unit" |
| `billing_method` | TEXT | fixed, hourly, usage, per_unit |
| `is_optional` | BOOLEAN | Client can toggle on/off |
| `is_selected` | BOOLEAN | Client's current selection (default true) |
| `is_recurring` | BOOLEAN | Recurring vs one-time |
| `billing_frequency` | TEXT | monthly, quarterly, etc. |
| `is_taxable` | BOOLEAN | Subject to tax (derived from the catalog service when not supplied) |
| `tax_region` | TEXT | Tax jurisdiction |
| `tax_rate` | NUMERIC(10,4) | Exact applied tax percentage (e.g. `6.875`, not rounded) |
| `tax_amount` | BIGINT | Calculated tax (cents) |
| `is_discount` | BOOLEAN | If true, this is a discount line |
| `discount_type` | TEXT | percentage or fixed |
| `discount_percentage` | INTEGER | For percentage discounts; whole percentages only |
| `applies_to_item_id` | UUID | Scoped to specific item |
| `applies_to_service_id` | UUID | Scoped to specific service |
| `phase` | TEXT | Phase/section label for grouping |
| `display_order` | INT | Sort position |
| `image_document_id` | UUID | Product document the line's picture came from (nullable, no FK) |
| `image_file_id` | UUID | Stored JPEG preview the quote shows. Once set it does not follow later changes to the document (nullable, no FK; partial index `quote_items_tenant_image_file_idx` on `(tenant, image_file_id)`) |
| `image_hidden` | BOOLEAN | `true` when the user chose "No image" for the line; null/false means no choice was made |

### `quote_activities` Table

Audit trail for all quote state changes.

| Column | Type | Description |
|--------|------|-------------|
| `tenant` | UUID | Tenant isolation key |
| `activity_id` | UUID | Primary identifier |
| `quote_id` | UUID | Parent quote |
| `activity_type` | TEXT | created, updated, sent, accepted, etc. |
| `description` | TEXT | Human-readable description |
| `performed_by` | UUID | User who performed action |
| `metadata` | JSONB | Additional context |
| `created_at` | TIMESTAMP | When activity occurred |

### Document Template Tables

| Table | Purpose |
|-------|---------|
| `quote_document_templates` | Tenant-specific PDF rendering templates (AST JSON) |
| `standard_quote_document_templates` | System-wide default templates |
| `quote_document_template_assignments` | Tenant-to-template mapping |

---

## Line Items

### Service Catalog Integration

When adding an item from the service catalog, the following fields are denormalized from the catalog:
- `service_name`, `service_sku`, `unit_price`, `unit_of_measure`, `billing_method`

Rate overrides are supported — the `unit_price` on the quote item can differ from the catalog default.

### Product Images

Catalog products can carry document attachments (via the shared document associations), and one image can be marked as the product image; otherwise the oldest attached image is used. Product files are internal only. Attaching or marking requires `service:update`, and deleting a product leaves its documents in the library. The REST API exposes `GET /api/v1/products/{id}/documents`, `DELETE /api/v1/products/{id}/documents/{documentId}` and `PUT /api/v1/products/{id}/primary-image`; `POST /api/v1/documents` and the MCP `attach_file` tool accept `product` as the entity type.

When a product is added to a quote, the line takes the product image along with name and price, and stores it in `image_document_id` / `image_file_id`. The picture stays with the quote even if the product document is later replaced, detached or deleted: `StorageService.deleteFile` leaves files marked `kept_for_quotes` in place, and the mark is cleared (and an otherwise unused file removed) after the last quote line stops using it. A line can drop its picture ("No image", `image_hidden = true`) or take the product's current image. Duplicates, templates, revisions, workflow copies and ordered-quote imports carry the image and the "No image" choice.

Sending a quote (UI, API or workflow) tries once to generate any missing preview. Lines still without one are sent without a picture, and this is recorded on the quote. Portal, public-link and editor images are embedded as data, so those views need no document or file IDs. The public acceptance fingerprint changes only for quotes with pictures.

### Custom Line Items

Items without a `service_id` are custom/manual entries where the user provides all fields directly.

### Optional Items

Items marked `is_optional = true` can be toggled by the client in the portal. The `is_selected` field tracks the client's current selection. Optional items with `is_selected = false` are excluded from totals and from conversion.

### Recurring vs One-Time

The `is_recurring` flag and `billing_frequency` determine how items are handled during conversion:
- **Recurring items** → contract lines
- **One-time items** → invoice charges

### Phase Grouping

The `phase` text field groups items visually in the UI and PDF. Items with the same phase label are rendered together under a section header.

### Ordering

`display_order` controls the visual sort order. Reorder operations update all items in batch.

---

## Tax and Discounts

### Tax Calculation

Tax integrates with the existing `taxService.calculateTax()`:
- Called per line item based on `tax_region` and item taxability
- Honors client tax exemptions
- Supports reverse-charge scenarios
- `tax_source` field tracks whether tax was calculated internally or externally
- `tax_rate` stores the exact percentage used in the calculation (`numeric(10,4)`, matching `tax_rates.tax_percentage`), so a 6.875% line persists `6.875` rather than a rounded `7`. API and workflow schemas accept any non-negative number.

### Line Taxability

Quote items follow the same rule as manual invoice charges, via `deriveServiceTaxTreatment` (`shared/billingClients/serviceTaxTreatment.ts`):
- When `is_taxable` is omitted on create or on a service change, it is derived from the catalog service's `tax_rate_id`: no rate id → non-taxable; a rate id → taxable in that rate's region; a rate id that resolves to no tenant rate → non-taxable. A non-taxable service therefore never picks up the client's default rate.
- Items with no catalog service fall back to `is_taxable = true`.
- An explicit `is_taxable` / `tax_rate` from the caller is respected. The schemas no longer default `is_taxable` to `true`, so an omitted value is distinguishable from an explicit one.
- Both creation paths (`packages/billing` `QuoteItem` and the workflow-runtime `crmWorkerDal`) use the helper. The line item editor exposes a per-line **Taxable** checkbox, pre-set from the picked service's `tax_rate_id`.

### Discounts Before Tax

Discounts reduce the taxable base before tax is computed, following the same allocation rule as invoices (`quoteCalculationService` uses `allocateIncludedQuoteDiscounts`; see [tax_calculation_allocation.md](tax/tax_calculation_allocation.md)). A targeted discount is spread over its target items; a quote-level discount is spread pro rata over all positive non-discount items, taxable and exempt, and only the taxable share lowers tax. Tax never goes negative. Because quotes, billing preview and invoices apply the same rule, quote tax equals the tax on the invoice converted from it.

### Discounts

Discounts are represented as separate line items with `is_discount = true`:

| Scope | Field | Behavior |
|-------|-------|----------|
| Item-scoped | `applies_to_item_id` | Applies to a specific line item |
| Service-scoped | `applies_to_service_id` | Applies to all items of a given service |
| Quote-level | Neither set | Applies to the quote total |

Discount types:
- **Percentage**: uses `discount_percentage` field
- **Fixed**: uses `unit_price` as the fixed discount amount

---

## Totals Calculation

Totals are recalculated on every item mutation (add, update, remove, reorder).

```
subtotal       = SUM(total_price) for non-discount, selected items
discount_total = SUM(discount amounts) for applicable discount lines
tax            = SUM(tax_amount) for selected, taxable items (computed on post-discount amounts)
total_amount   = subtotal - discount_total + tax
```

Items with `is_optional = true` and `is_selected = false` are excluded from all totals.

Service: `packages/billing/src/services/quoteCalculationService.ts`

---

## Versioning

When a sent or rejected quote needs changes, a **revision** is created rather than editing in place:

1. A new `quotes` row is created with `version = prev + 1`
2. `parent_quote_id` links to the original quote (first version)
3. All `quote_items` are cloned to the new version
4. The old version's status is set to `superseded`
5. The same `quote_number` is reused across versions (displayed as "QUO-0042 v2")

The version history chain can be queried via `parent_quote_id` to display all versions with navigation in the UI.

---

## Document Templates and PDF Generation

### Template Architecture

Quote document templates use the same AST (Abstract Syntax Tree) engine as invoice templates:

- **AST schema**: Extended to support quote-specific node types
- **Value bindings**: `quoteNumber`, `quoteDate`, `validUntil`, `status`, `scope`, totals, T&C, version
- **Collection bindings**: `lineItems` (with optional/recurring flags), phases
- **Standard templates**: `standard-quote-default` (clean layout), `standard-quote-detailed` (full branding, phase grouping), `standard-quote-grouped`, `standard-quote-by-location`, and `standard-quote-product-pages` ("Quote With Product Pages": the default quote plus one page per product; used only when selected)
- **Images**: PDFs embed document images referenced by a full URL on the app's own host. In template-based PDFs, images that cannot be embedded are omitted and logged instead of printing their alt text

### PDF Generation Flow

```
Fetch quote → mapDbQuoteToViewModel → Evaluate AST → Render HTML → Puppeteer → PDF buffer → Store in file storage
```

### Preview

In-browser preview renders the template without Puppeteer, using the same AST evaluation and React rendering pipeline as invoices. Previewing a real quote renders it in the client's language, the same as the PDF the client receives; the designer's language selector previews sample data in any supported locale.

### Localization

Standard quote templates carry `{ i18nKey, defaultValue }` labels, so their chrome, dates, numbers and currency render in the recipient's locale. Customized templates are literals and are never re-worded. See [document-template-translation.md](./document-template-translation.md).

### Template Selection Priority

1. Per-quote `template_id` override
2. Tenant default quote template (via `quote_template_assignments`)
3. Fallback to `standard-quote-default`

### Key Files

- Adapter: `packages/billing/src/lib/adapters/quoteAdapters.ts`
- Bindings: `packages/billing/src/lib/quote-template-ast/bindings.ts`
- Standard templates: `packages/billing/src/lib/quote-template-ast/standardTemplates.ts`
- Template selection: `packages/billing/src/lib/quote-template-ast/templateSelection.ts`
- PDF service: `packages/billing/src/services/pdfGenerationService.ts`

---

## Email Sending

### Send Quote Action

1. Validates quote is in sendable state (draft or approved)
2. Generates PDF
3. Sends email to one or more addresses (defaults to primary contact, supports additional recipients)
4. Updates `sent_at` timestamp, status → `sent`
5. Logs activity

### Email Templates

| Template | Trigger |
|----------|---------|
| Quote Sent | When MSP sends quote to client |
| Quote Reminder | For quotes approaching `valid_until` |
| Quote Accepted (`quote-accepted-msp-email`) | Sent to MSP recipients when a quote is accepted (see below) |
| Quote Rejected (`quote-rejected-msp-email`) | Sent to MSP recipients when a quote is rejected (see below) |

### MSP Decision Notifications

Every quote decision (client portal, public email link, or MSP **Mark as accepted**; accept and reject) notifies the quote's MSP recipients in-app and by email. It is wired at the single decision seam, so no decision channel can skip it.

- **Enqueue, don't send.** `quoteDecisionService.decideInTransaction` registers `enqueueQuoteDecisionMspNotification` with `registerAfterCommit`, only on the path that actually decides the quote. A rolled-back decision notifies no one, and a retry that finds the quote already decided registers nothing. The email-link finalization (`quoteAcceptanceFinalizationService.ts`) enqueues the same job again before PDF generation as a durable retry. Enqueue failures are logged and never thrown, so the client's request never waits on SMTP or fails because of notification.
- **Worker.** The `quote-decision-msp-notification` job (`server/src/lib/jobs/handlers/quoteDecisionMspNotificationHandler.ts`, `maxAttempts: 3`, forwarded by the EE Temporal worker) runs `notifyMspOfQuoteDecision` in `packages/billing/src/services/quoteDecisionNotificationService.ts`.
- **Recipients.** The quote creator (`quotes.created_by`) and the performer of the latest `sent`/`resent` activity. For `accepted` decisions on a quote linked to an opportunity, the opportunity owner (`opportunities.owner_id`) is added too. The owner lookup is non-fatal. Recipients are de-duplicated, the acting user is removed for `msp_marked` decisions, and only active `internal` users are kept.
- **Channels.** In-app via `createNotificationFromTemplateInternal` (internal category `quotes`, subtypes/templates `quote-accepted` / `quote-rejected`, linking to `/msp/billing?tab=quotes&quoteId=<id>&mode=detail`), and email via the notification service with `mailClass: 'sales'` and an absolute MSP link. Per-user email preferences gate only the email channel.
- **Idempotency.** Each `(decision_id, user_id, channel)` is claimed in the `quote_decision_notification_deliveries` ledger (shared `deliveryLedger`), so retries never duplicate delivery. Failed email rows are reclaimable. Rows left in `sending` after a crash need reconciliation, and no sweeper exists yet. Each recipient and channel is isolated, so one failure does not suppress the others.
- **Catalog.** Migration `20261205120100_add_quote_decision_notification_catalog.cjs` adds the internal and email subtypes and templates in all locales. `20261205120200_create_quote_decision_notification_deliveries.cjs` creates the ledger.

### Email Logging

All sent emails are logged in `email_sending_logs` with `entity_type = 'quote'`, including delivery metadata.

Templates: `packages/billing/src/lib/quote-email-templates.ts`

---

## Client Portal

### Quotes Tab

A "Quotes" tab is added to the client portal billing overview, accessible to all client portal users with billing permissions.

- Quote list: DataTable with Quote #, Title, Amount, Status, Date
- Status filter
- Row click navigates to quote detail

### Quote Detail

- Full line items display with optional item toggles
- Toggling optional items recalculates totals client-side
- Optional item selections are saved only on accept; reloading the page before then restores the MSP's selection
- Client-friendly status text ("Awaiting Your Response", "Accepted", etc.)
- Terms and conditions display

### Accept / Reject (portal)

- **Accept**: Persists client's optional item selections, sets `accepted_at` and `accepted_by` (portal user), status → `accepted`. The MSP then reviews the client's configuration choices before converting.
- **Reject**: Opens comment field, sets `rejected_at` and `rejection_reason`, status → `rejected`
- **Total changed before accept**: the page sends the total it shows, and the server compares it with the total it has just recalculated for the chosen optional items. Any difference, higher or lower, refuses the accept. The quote stays `sent` with the corrected total saved and the MSP's optional selection unchanged, and no decision, activity, event or notification is recorded. The page shows the new total with a "The total has changed" notice, keeps the client's optional choices, and the client can accept again without reloading. Reject is not checked.

### Data Returned to the Browser

Portal quote list, detail, accept and reject actions return an explicit list of fields. Cost, internal notes, staff IDs and activity history are not sent to the client portal.

### Viewed Tracking

`viewed_at` is set on the client's first portal view of the quote (deduplicated — only the first view is recorded). Visible to the MSP on the quote detail page.

### Key Files

- Portal actions: `packages/client-portal/src/client-portal-actions/client-billing.ts`
- Portal quote list: `packages/client-portal/src/components/billing/QuotesTab.tsx`
- Portal quote detail: `packages/client-portal/src/components/billing/QuoteDetailPage.tsx`

---

## Public Email-Link Acceptance

Quotes can also be accepted or rejected by clients who follow a tokenized link, without logging into the portal. Each link is scoped to one quote and one recipient. The public page at `/quote/[token]` resolves the token and shows the quote view before any action is taken.

### Authorization model

The token is the sole authorization. `POST /api/quote/[token]/decision` re-resolves the token on submit inside the transaction: the link must exist, not be revoked, not be expired, and the quote must still be in `sent` status. A link that has already been used to decide the quote returns `409 already_decided`. An expired or revoked link returns `404 invalid_link`.

### Accept flow

1. The client views the public quote page. Optional items can be toggled; the page shows a preview total before the client commits.
2. To accept, the client must enter their **full name** (typed e-signature) and check an agreement checkbox. Title is optional.
3. The agreement version and a hash of its content are stored in `quote_agreements` so the exact terms the signer saw are on record.
4. On submit, the optional-item selection is committed, the decision is recorded, and the quote moves to `accepted`. The decision row stores the signer's full name, email (from the link), IP address, user agent, timestamp, link ID, and a content fingerprint of the quote view at decision time.
5. The page shows the confirmed totals and selection after a successful accept.

### Reject flow

Rejection requires a comment. The comment is stored as `rejection_reason`; the quote moves to `rejected`.

### Edge cases

- **Quote changed between render and submit** ("changed since you opened it"): the page notifies the client that the quote has been updated and asks them to reload the page to see the updated total. The server has already saved the corrected totals, so the reloaded page shows the new figures and can be submitted. No decision is recorded for the stale submission.
- **Quote already decided**: the page shows the decision date and the existing outcome instead of action buttons.
- **Expired or revoked link**: the page shows a specific "link no longer valid" message. The submit endpoint returns a generic `404 invalid_link` to avoid leaking state.

### MSP visibility

After a client accepts via email link, the quote detail page and activity log show the signer: "Accepted by [Full Name] ([email]) via email link, [date]". The same `onQuoteAccepted` event fires as for a portal acceptance, unlocking the same conversion actions.

### Key Files

- Public page: `packages/billing/src/app/quote/[token]/page.tsx`
- Decision service: `packages/billing/src/lib/services/quoteLinkDecisionService.ts`
- Agreement model: `packages/billing/src/lib/models/quoteAgreement.ts`

---

## Importing Externally Ordered Quotes

A client may already have ordered from a quote built in an outside quoting tool. Instead of re-keying that quote, sending it and waiting for an acceptance the client has already given, an integration can import it with `POST /api/v1/quotes/import-ordered` (or the `orderedQuoteImport` service in `packages/billing/src/services/orderedQuoteImport`). The import creates the quote **already accepted**, in one transaction, and can create the follow-on records in the same call.

### What the import records

- The quote is created and moved straight from `draft` to `accepted`. The decision is recorded with method `external`, the `accepted_at` time supplied by the source (it may not be in the future), and the person who accepted (`accepted_by.name` and/or `accepted_by.email`) as the signer. The importing user is recorded as the actor, never as the signer.
- The quote keeps its origin: `source.system` (a lowercase key such as `salesbuildr`), `source.external_quote_id`, and optionally `source.external_number` and `source.url`. The quote detail and quote form show **"Ordered in {source}, #{number}"** with a link back to the source, whatever the quote's later status. The decision and the activity log read "Ordered by … in an external quoting tool"; the signed document labels the method **External order** and does not name the tool.
- Each line is exactly one of: a catalog `service_id`, a `product` descriptor (name, SKU, MPN, vendor, manufacturer, cost, serialized), or `custom: true` for free text such as labour or a setup fee. Amounts are integers in minor units. Lines may carry a percentage or fixed discount and, for recurring lines, a `billing_frequency`.
- A free-text line stays on the accepted quote and is converted from there. It cannot be recurring, because a contract bills recurring lines on a catalog item.
- An optional `discount` (percentage or fixed) applies to the whole order and is spread over its lines, like a whole-quote discount entered in AlgaPSA. Quotes hold whole percentages only, so a fractional percentage on a line or on the order is stored as the fixed amount it takes off.

### Follow-on options

| Option | Values | Effect |
|--------|--------|--------|
| `one_time_products` | `sales_order`, `ticket_materials`, `project_materials`, `none` (default) | Puts one-time product lines on a draft sales order, or adds them as materials on the ticket (`ticket_id`) or project (`project_id`) that delivers them. With `ticket_materials`, send `new_ticket` (`board_id`, optional `title`) instead of `ticket_id` to open a ticket for the order; it is created together with its materials, only when the order has product lines, and the contact is not notified |
| `recurring_lines` | `draft_contract`, `none` (default) | Creates a draft contract for the recurring lines |
| `create_missing_products` | boolean | Adds product descriptors that do not match the catalog as new products (needs `product_service_type_id`). Created products carry **no catalog price**; the response lists them with `needs: "catalog_price"` and the price quoted to this client for reference |
| `win_opportunity` | boolean | Marks the linked `opportunity_id` as won, using the same close gates as a manual win. An opportunity that is already won stays won. If it has no contract yet, the draft contract of this import is recorded on it, with or without this option |

Each step reports its own outcome (`done`, `not_requested`, `nothing_to_do` or `not_done`, with a machine-readable code), and lines a step could not convert are listed under `not_converted`.

### Repeat imports

The import is keyed on `source.system` + `source.external_quote_id`. Sending the same quote again returns `outcome: "already_imported"` (HTTP `200` instead of `201`) and creates nothing new. The response flags `content_differs` when the quote sent now differs from the one imported and `options_differ` when different options were sent — the options of the first import are the ones that count. If `complete` is `false`, a step failed unexpectedly; sending the same quote again runs only the missing steps.

### Permissions

The import needs `billing:create` and `billing:update`, plus a permission for each record its options touch: `service:create` to create missing products (and `inventory:create` for serialized ones), `ticket:update` or `project:update` with record-level access to the target ticket or project, `ticket:create` when `new_ticket` is used, and `opportunities:update` when an opportunity is linked. All checks run before the first write. A ticket or project the caller cannot update is reported as not found. Client-portal users cannot import quotes.

### Unpriced catalog items

Because imported products may have no catalog price, a missing price is treated as "no price", never as `0`, across billing: manual invoice lines, usage presets, the contract line preset picker, product edit and quick add, and the RMA unreturned-unit charge. A manual invoice line and an RMA charge refuse an unpriced item until a price is entered.

Service: `packages/billing/src/services/orderedQuoteImport/orderedQuoteImportService.ts`

---

## Conversion Workflows

An accepted quote's items convert along three routes, by item kind:

- **Recurring items** → contract lines.
- **One-time product items** (catalog `item_kind: 'product'`) → a **sales
  order**, billed on fulfillment. Once a sales order exists for the quote,
  those lines (and discounts tied to them) are excluded from invoice
  conversion — sales order and direct invoicing are mutually exclusive fates
  for the same product line, so nothing double-bills.
- **Remaining one-time items** → invoice charges.

Quote lines that were already delivered as **ticket or project materials**
(for example by an [externally ordered quote import](#importing-externally-ordered-quotes)
with `one_time_products: ticket_materials` or `project_materials`) bill on that
ticket or project, so contract, sales-order and invoice conversion all skip
them, and the conversion preview lists them as excluded. This keeps hardware
from being billed twice.

The UI exposes this as a single **Convert to…** button on an accepted quote.
It opens the Conversion Preview dialog, and the dialog's footer offers only the
actions the preview says are possible — Create Sales Order, Create Draft
Contract, Create Draft Invoice. When the sales-order and invoice paths compete
for the same product lines, Create Sales Order is the primary button and
Create Draft Invoice renders as the secondary (outline) action. There is no
combined-conversion button (the `convertQuoteToBoth` action still exists for
API callers); impossible actions simply don't render, so a conversion can no
longer be launched into an error the preview didn't show.

### Quote to Sales Order

For each selected, non-discount **product** one-time item:
1. Creates a draft `sales_orders` row (`invoice_mode: 'on_fulfillment'`,
   linked by `quote_id`) with `sales_order_lines` per product
2. Product lines validate first: catalog reference, positive integer quantity,
   integer unit price in cents
3. From then on, invoice conversion excludes those lines
   (`excludeSalesOrderProductItems`); they bill from the sales order when
   fulfilled

### Quote to Contract

For each **recurring** quote item (where `is_selected = true`):
1. Creates a new contract (status: draft)
2. Creates `contract_line` entries matching billing method, stamping `service_category` from each item's `service_catalog.category_id` so category-based billing splits see the line
3. Creates service configurations (`_fixed_config`, `_hourly_config`, `_usage_config`)
4. Creates `client_contracts` assignment
5. Sets `quote.converted_contract_id`

### Quote to Invoice

For each **one-time** quote item (where `is_selected = true`):
1. Creates a new invoice (status: draft, `is_manual: true`)
2. Creates `invoice_charge` entries with matching fields
3. Resolves the invoice's `tax_source` from the client's effective tax configuration (`getEffectiveTaxSourceForClient`), never from `quote.tax_source`:
   - **Internal-tax client**: each charge keeps the quote row's `tax_amount`, `tax_rate` and `total_price` verbatim (the tax the customer accepted); nothing is recomputed
   - **External-tax client** (client override or tenant default): the invoice starts as `pending_external` with zero per-charge `tax_amount`/`tax_rate`, and the accounting integration fills tax after export
   - The `packages/billing` conversion service and the workflow-worker `crmWorkerDal` path apply the same resolution
4. Sets `quote.converted_invoice_id`

### Combined Conversion

`convertQuoteToBoth` (action-level; not offered in the dialog):
1. Contract conversion runs for recurring items
2. Invoice conversion runs for one-time items
3. Both run in a single transaction (atomic — rolls back on failure)
4. Both `converted_contract_id` and `converted_invoice_id` are set
5. Status → `converted`

### Conversion Preview

`buildQuoteConversionPreview` mirrors the conversions exactly — including the
sales-order exclusion — so the dialog can never promise charges the conversion
then refuses. It buckets every item into `contract_items`, `invoice_items`,
`sales_order_items` and `excluded_items` (with a per-item reason), and reports
`existing_sales_order` when the quote already converted to one. With an
existing sales order, its claimed lines appear under "On Sales Order {number}"
annotated "billed on fulfillment", and the invoice bucket holds only what
direct invoicing would actually bill. With no sales order yet, product lines
appear in both the invoice and sales-order buckets — they go to whichever
conversion runs first.

### Post-Conversion Links

- Quote detail shows links to the created contract/invoice
- Contract detail page links back to the source quote

Service: `packages/billing/src/services/quoteConversionService.ts`

---

## Approval Workflow

An optional internal approval workflow can be enabled per tenant.

### Flow

```
Draft → Submit for Approval → Pending Approval → Approve → Approved → Send
                                                → Request Changes → Draft
```

### Configuration

- Approval can be enabled/disabled per tenant via billing settings
- When disabled, drafts can be sent directly
- When enabled, drafts must go through approval before sending

### Permission

A dedicated `quotes:approve` permission controls who can approve quotes, separate from the general `billing:update` permission.

### Approval Dashboard

An approval dashboard (following the `ManagerApprovalDashboard` pattern) lists quotes pending approval with approve/reject actions and optional comments.

### Key Files

- Settings: `packages/billing/src/lib/quoteApprovalSettings.ts`
- Dashboard: `packages/billing/src/components/billing-dashboard/quotes/QuoteApprovalDashboard.tsx`
- Route: `/msp/quote-approvals`

---

## Quote Templates

There are two distinct concepts of "templates" in the quoting system:

### Business Templates (Reusable Configurations)

Quotes with `is_template = true` serve as reusable configurations with predefined line items. They follow the contract template pattern:
- Not numbered, don't go through the status lifecycle
- "Create from Template" copies a template's items into a new draft quote
- "Save as Template" creates a business template from an existing quote
- Templates store predefined line items, default terms, and description/scope

### Document Templates (PDF Rendering)

Stored in `quote_document_templates` and rendered via the shared AST engine. These define how a quote looks as a PDF/HTML document, not what it contains. See [Document Templates and PDF Generation](#document-templates-and-pdf-generation).

---

## Auto-Expiration

Quotes past their `valid_until` date are expired through two mechanisms:

### On-Access Check

Every call to `getById` checks if `valid_until < today` and status is `sent`. If so, the quote is automatically set to `expired` before being returned.

### Background Job

A scheduled job runs periodically to bulk-expire qualifying quotes across all tenants, complementing the on-access check for quotes that aren't actively being viewed.

Handler: `server/src/lib/jobs/handlers/expireQuotesHandler.ts`

---

## Permissions and Security

| Permission | Scope |
|------------|-------|
| `billing:read` | View quotes |
| `billing:create` | Create quotes |
| `billing:update` | Edit quotes |
| `billing:delete` | Delete/archive quotes |
| `quotes:approve` | Approve/reject quotes in approval workflow |

All server actions are wrapped with `withAuth()`. All database queries are tenant-scoped.

Client portal users with billing permissions can:
- View their own quotes
- Toggle optional items
- Accept or reject quotes

Client portal users **cannot**:
- Edit quote content
- Manually change quote status
- View other clients' quotes

---

## Feature Flags

The quoting system is gated behind feature flags for gradual rollout. The feature flag controls visibility of:
- Quotes tab in the billing dashboard
- Quote-related menu items in the sidebar
- Quote approval dashboard route

Runtime flag: defined in `packages/core/src/lib/featureFlagRuntime.ts`

---

## Key Files

### Types and Schemas

| File | Purpose |
|------|---------|
| `packages/types/src/interfaces/quote.interfaces.ts` | Core TypeScript interfaces (`IQuote`, `IQuoteItem`, `IQuoteActivity`, `QuoteStatus`) |
| `packages/billing/src/schemas/quoteSchemas.ts` | Zod validation schemas and status transition rules |

### Models (Data Access)

| File | Purpose |
|------|---------|
| `packages/billing/src/models/quote.ts` | Quote CRUD, listing, auto-expiration |
| `packages/billing/src/models/quoteItem.ts` | Line item CRUD, reorder, service catalog lookup |
| `packages/billing/src/models/quoteActivity.ts` | Audit trail entries |
| `packages/billing/src/models/quoteDocumentTemplate.ts` | Document template CRUD |

### Server Actions

| File | Purpose |
|------|---------|
| `packages/billing/src/actions/quoteActions.ts` | All quote server actions (CRUD, send, convert, approve, duplicate) |
| `packages/billing/src/actions/quoteDocumentTemplates.ts` | Document template actions |
| `packages/billing/src/actions/quoteTemplatePreview.ts` | Template preview actions |

### Services

| File | Purpose |
|------|---------|
| `packages/billing/src/services/quoteCalculationService.ts` | Totals recalculation |
| `packages/billing/src/services/quoteConversionService.ts` | Quote to contract/invoice conversion |
| `packages/billing/src/services/pdfGenerationService.ts` | PDF generation (invoices, quotes, documents) |

### UI Components (MSP)

| File | Purpose |
|------|---------|
| `packages/billing/src/components/billing-dashboard/quotes/QuotesTab.tsx` | Quote list with filters |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteForm.tsx` | Create/edit form |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteDetail.tsx` | Read-only detail view with actions |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteLineItemsEditor.tsx` | Line item management |
| `packages/billing/src/components/billing-dashboard/quotes/QuotePreviewPanel.tsx` | In-browser PDF preview |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteStatusBadge.tsx` | Status badge component |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteConversionDialog.tsx` | Conversion preview and confirmation |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteApprovalDashboard.tsx` | Internal approval dashboard |
| `packages/billing/src/components/billing-dashboard/quotes/QuoteDocumentTemplateEditor.tsx` | Document template editor |

### UI Components (Client Portal)

| File | Purpose |
|------|---------|
| `packages/client-portal/src/components/billing/QuotesTab.tsx` | Client quote list |
| `packages/client-portal/src/components/billing/QuoteDetailPage.tsx` | Client quote detail with accept/reject |
| `packages/client-portal/src/client-portal-actions/client-billing.ts` | Portal server actions |

### Template AST

| File | Purpose |
|------|---------|
| `packages/billing/src/lib/quote-template-ast/bindings.ts` | Quote-specific AST bindings |
| `packages/billing/src/lib/quote-template-ast/standardTemplates.ts` | Default and detailed template ASTs |
| `packages/billing/src/lib/quote-template-ast/templateSelection.ts` | Template resolution logic |
| `packages/billing/src/lib/adapters/quoteAdapters.ts` | DB → ViewModel mapping |

### Database

| File | Purpose |
|------|---------|
| `server/migrations/20260320100000_create_quotes_tables.cjs` | Core tables migration |
| `server/migrations/20260320101000_add_tax_source_to_quotes.cjs` | Tax source field |
| `server/migrations/20260320102000_create_quote_document_templates.cjs` | Document template tables |
| `server/migrations/20260320103000_create_standard_quote_document_templates.cjs` | Standard document templates |
| `server/migrations/20260320104000_create_quote_document_template_assignments.cjs` | Template assignment table |
| `server/migrations/20260320105000_add_quote_approval_permission.cjs` | `quotes:approve` permission |
| `server/migrations/20260320160000_expand_quote_status_check_for_approval.cjs` | Adds `pending_approval` / `approved` statuses |
| `server/migrations/20260320170000_allow_quote_number_revisions.cjs` | Quote number reuse across revisions |
| `server/migrations/20260320180000_add_quote_to_document_associations_entity_type.cjs` | Quote-document associations |
| `server/migrations/20260409120000_add_cost_to_quote_items.cjs` | Cost tracking on quote items |
| `server/migrations/20260415120000_add_location_to_quote_items.cjs` | Location tracking on quote items |
| `server/migrations/20260416120000_add_by_location_standard_quote_template.cjs` | By-location standard template |
| `server/seeds/dev/13_next_number.cjs` | QUOTE entity type seed |

### Routes

| Route | Purpose |
|-------|---------|
| `/msp/billing?tab=quotes` | Billing dashboard quotes tab (quote detail rendered in-page, not via a dedicated route) |
| `/msp/quote-approvals` | Approval dashboard |
| `/msp/quote-document-templates` | Document template editor |
| `/client-portal/billing/quotes/[quoteId]` | Client portal quote detail |

### Tests

| Location | Coverage |
|----------|----------|
| `packages/billing/tests/quote/` | Unit tests (schemas, calculations, templates, PDF, emails) |
| `server/src/test/infrastructure/billing/quotes/` | Infrastructure tests (CRUD, conversion, expiration) |
| `packages/client-portal/src/client-portal-actions/` | Client portal action tests |
