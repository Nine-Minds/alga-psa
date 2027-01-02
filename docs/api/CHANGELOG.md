# API Changelog

Notable, externally visible changes to the Alga PSA REST API, newest first.

## 2027-01-02 — The aging report follows client limits on billing records

**Affected endpoints:** `GET /api/v1/financial/reports/aging`

A caller whose authorization bundle limits `billing` to certain clients now gets only those clients' balances. Before, only limits on `client` were applied.

## 2027-01-02 — License orders have payment states and return the payment link

**Affected endpoints:** `POST /api/v1/service-requests/{definitionId}/submissions` and its replays with the same `clientSubmissionKey`

- **New `executionStatus` values.** `awaiting_payment` after the checkout is created, and `unpaid` when it ends without payment. A license order is `succeeded` only once the license has been issued. It used to be `succeeded` as soon as the checkout existed.
- **`paymentLink`.** While the order is `awaiting_payment`, `data.paymentLink` holds `url` and `expiresAt`. Anyone who has the link can open it, so pass it only to the buyer. Repeating the call with the same `clientSubmissionKey` returns the current link while the checkout is open. Otherwise it is `null`.

**Migration note:** Code that treats every status other than `failed` as done must handle the two new values.

## 2027-01-01 — Billing profile writes and invoice layouts on clients are checked

**Affected endpoints:** `POST`, `PUT` and `DELETE` on `/api/v1/clients/{id}/billing-profiles` and below, `POST /api/v1/clients`, `PUT /api/v1/clients/{id}`

- **Billing profiles.** Every write, including rename, archive and delete, needs `billing:update` as well as `client:update`; otherwise it returns `403`. Before, only changes to a billing setting did.
- **Invoice layout.** An `invoice_template_id` that is neither one of the tenant's layouts nor a standard layout returns `400`. Sending the stored value again is not checked, and an empty string is stored as `null`.

**Migration note:** Integrations that manage billing profiles with `client:update` alone need `billing:update` added to their role.

## 2027-01-01 — Exported drafts cannot be deleted

**Affected endpoints:** `DELETE /api/v1/invoices/{id}`

A draft that was exported to any accounting system, or included in a delivered export file, returns `409` and stays. Previously only QuickBooks Online exports were protected. Void such an invoice in the app; there is no REST endpoint for that. While an export is being prepared, the `409` message asks you to wait, and the request can be retried afterwards.

## 2027-01-01 — Workflow tasks follow their assignment

**Affected endpoints:** `GET /api/v1/workflows/tasks`, `GET /api/v1/workflows/tasks/{id}` and its `/claim`, `/unclaim` and `/complete`

- **Who can use a task.** Only internal users, and service principals with their own key. An assigned task is open to the users and role holders it names. An unassigned task is open to everyone while it is pending, then only to the person who claimed or completed it. When a principal acts for a user, a role match must hold for both.
- **No access** returns `404`, the same as an unknown task id.
- **Wrong state,** such as completing a closed task, returns `409`.

## 2027-01-01 — Uploading a ticket document needs a create permission

**Affected endpoints:** `POST /api/v1/tickets/{id}/documents`

Besides `ticket:update`, the caller needs `document:create` or `ticket_attachment:create`. Without either, the request returns `403` before the ticket is looked up. When a service principal acts for a user, both need the same grant.

**Migration note:** The default **PSA Dispatcher** role has `ticket:update` but neither create permission, so its API keys can no longer upload ticket files.

## 2027-01-01 — Billing values on client create need `billing:update`

**Affected endpoints:** `POST /api/v1/clients`

**Changes:**

- **Permission.** Saving billing values on a new client needs `billing:update` as well as `client:create`. This covers `payment_terms`, `billing_cycle`, `credit_limit`, `preferred_payment_method`, `auto_invoice`, `invoice_delivery_method`, `invoice_template_id`, `billing_contact_id` and `billing_email`.
- **Without it,** the request still returns `201`. The client is created with default billing settings and `data.warnings` names the fields that were not saved. Check for `warnings` if your integration relies on these values.
- **Defaults are not affected.** `billing_cycle: "monthly"`, `auto_invoice: false`, `null` and empty strings need no extra permission.

## 2027-01-01 — Time sheet submitting, approving and reversing follow one set of rules

**Affected endpoints:** `PUT /api/v1/time-sheets/{id}`, `POST /api/v1/time-sheets/{id}/submit`, `.../approve`, `.../reject`, `/api/v1/time-sheets/{id}/reverse-approval`, `POST /api/v1/time-sheets/bulk`, and the time entry create, update and approve endpoints

The time sheets screens and the API now share one lifecycle.

**Changes:**

- **Empty sheets cannot be submitted.** A time sheet needs at least one time entry.
- **Resubmitting sends every entry back for review.** All entries of a reopened sheet, or one that had changes requested, are submitted again with it.
- **Approved entries stay locked on a reopened sheet.** Reopening a sheet that already has invoiced time is not allowed.
- **Reversing an approval needs both the `time_sheet:reverse` and the `time_sheet:manage` rights.** Working on another person's time sheet needs the right to approve or manage time sheets, plus either access to everyone's time sheets or being that person's manager.
- **Reject takes a note only.** `POST /api/v1/time-sheets/{id}/reject` accepts `notes` and nothing else; it no longer accepts the general update fields.
- **Bulk now approves.** `POST /api/v1/time-sheets/bulk` used to list time sheets. It now approves up to 50 submitted sheets and reports a result for each.
- **Submitting needs the `time_sheet:submit` right,** as the screens already required.
- **A status in `PUT /api/v1/time-sheets/{id}`** (`approval_status`, with `change_reason` for `CHANGES_REQUESTED`) is treated as a request and runs through the same checks as the dedicated routes. An unchanged status is ignored.
- **Approving your own time** is allowed only when no other active internal user can approve it, and is recorded as self-approved.
- **Saving a time entry does not set its status.** A save may repeat the entry's current status (`DRAFT` for a new entry), which is ignored; any other status is refused.

**Migration note:** An integration that reversed approvals, acted for other users or relied on `POST /time-sheets/bulk` listing sheets needs to be updated.

## 2027-01-01 — Quote content can be edited in draft only

**Affected endpoints:** `PUT /api/v1/quotes/{id}`, `/api/v1/quotes/{id}/items` and below, `POST /api/v1/quotes/{id}/convert`

- **Drafts only.** Changing the content or the lines (add, update, delete, reorder) of a quote that is not a `draft` returns `409` and changes nothing. Create a revision instead.
- **Changing the client.** `PUT` with a new `client_id` returns `400` while a line has a `location_id` the new client does not own, or while the quote is linked to an opportunity. Clear or replace the locations, or unlink the opportunity, first.
- **Conversion** needs `billing:read`, `billing:create` and `billing:update`.

## 2027-01-01 — A client's currency change carries over to its default contract

**Affected endpoints:** `PUT /api/v1/clients/{id}`

Changing `default_currency_code` now also changes the currency of the client's system-managed default contract. The request returns `409` with the reason, and saves nothing, when the client has an active or scheduled contract in another currency, or when the default contract has contract lines, unbilled charges or ticket materials, or invoices that are not voided.

## 2027-01-01 — An invoice whose tax cannot be worked out is refused

**Affected endpoints:** `POST /api/v1/invoices`, `PUT /api/v1/invoices/{id}`, `POST /api/v1/invoices/manual`

A tax error used to be logged and the invoice saved with $0 tax. The request now returns `422` with the reason and saves nothing. The error details carry `code`:

- `NO_TAX_RATE`: a taxable line is in a region with no active tax rate.
- `INVALID_DEFAULT_TAX_RATE`: the default tax rate cannot be applied to the client.

**Migration note:** A tenant with incomplete tax setup can see requests fail that used to create an invoice. Recurring billing runs refuse such invoices for the same reasons and leave the service period unbilled.

## 2027-01-01 — Moving a ticket to another client is checked

**Affected endpoints:** `PUT /api/v1/tickets/{id}`

The check runs when `client_id`, `contact_name_id`, `location_id` or `billing_profile_id` changes. A refused request saves nothing.

- **Scope.** A destination client or contact outside the caller's authorization bundle returns `403`. A caller limited to certain clients cannot clear `client_id` either.
- **Ownership.** A contact, location or billing profile in the request must belong to the resulting client; otherwise the request returns `400` on that field. When the client changes and one of them is left out, a value that belongs to the old client is set to `null`. The old client's contact group is dropped unless a new one is sent.
- **Linked assets.** While client-owned assets of another client are linked to the ticket, a client change returns `400` on `client_id` with the number of assets. Unlink them first. MSP-owned assets do not block the change.

## 2027-01-01 — CORS headers are sent to configured origins only

**Affected endpoints:** all

Responses used to echo any request `Origin` with `Access-Control-Allow-Credentials: true`. They now carry CORS headers only when the origin is the `NEXTAUTH_URL` origin or the origin the request itself arrived on. Outside production, `localhost` and `127.0.0.1` on ports 3000 and 3001 are also allowed.

**Migration note:** JavaScript on another website can no longer read API responses, even with a valid API key. Make the calls from a server. Server-to-server and native clients are not affected. For extensions, see "Cross-origin access for extensions" in the configuration guide.

## 2026-12-31 — Project-level webhooks are delivered with the full payload

**Affected:** outbound webhook events `project.created`, `project.updated`, `project.status_changed`, `project.assigned`, `project.closed` and `project.completed`

These events were lost whenever a webhook subscribed to them asked for the project's phases, and then no other webhook subscribed to the same event received it either. The full payload, which is the default, includes phases, and so does a `payload_fields` list with `phases` in it. The events are delivered now. Task events were not affected.

**Changes:**

- **Phase status.** In `phases`, `status_name` is the phase's status as it is stored, for example `In Progress`, and `status_id` is always `null`.

**Migration note:** Webhooks that exist today and are subscribed to these events will start to receive them, with no change on your side. Events that were missed before are not sent again.

## 2026-12-31 — Service principals can manage ticket links and custom external systems

**Affected endpoints:** `/api/v1/tickets/{id}/external-links`, `/api/v1/tickets/{id}/external-links/{linkId}`, `GET /api/v1/tickets/by-external-link`

Only MSP staff could use external links; the API key of a service principal was refused whatever its role allowed.

**Changes:**

- **Ticket links.** A service principal can read links with `ticket:read` and add, change and remove them with `ticket:update`.
- **Custom external systems.** `ticket:update` also lets a service principal add, change and delete the tenant's own external systems, as it does for staff. These have no REST endpoint.
- **Client users** are still refused.

**Migration note:** A service principal that already has a role with these permissions gains this access without further setup. Remove `ticket:update` from the role if it should not change links.

## 2026-12-31 — External links on projects and project tasks

**Affected endpoints:** new `/api/v1/projects/{id}/external-links`, `/api/v1/projects/tasks/{taskId}/external-links` (each with `/{linkId}`), `GET /api/v1/projects/by-external-link` and `GET /api/v1/projects/tasks/by-external-link`; `GET /api/v1/projects`, `GET /api/v1/projects/{id}/tasks`, `GET`, `POST /api/v1/projects/{id}/phases/{phaseId}/tasks`; `/api/v1/tickets/{id}/external-links`, `GET /api/v1/tickets/by-external-link`; `POST`, `PUT /api/v1/webhooks`; `POST /api/inbound/{tenantSlug}/{webhookSlug}`; `GET /api/v1/search`

A project, a project task or a task comment can now be linked to a record in another system, as tickets already can.

**Changes:**

- **Link endpoints.** `GET`, `POST`, `PATCH` and `DELETE` work as on tickets, with the same fields and the same `409` codes: `duplicate_external_link`, `origin_exists` and, on the lookups, `ambiguous_external_link`. Reading needs `project:read`, changing `project:update`. To link a task comment, send `entity_type: project_task_comment` with `comment_id` to the task's endpoint.
- **Creating a task.** `POST /projects/{id}/phases/{phaseId}/tasks` accepts `external_links`. If a link is refused, the task is not created.
- **List filters.** Project and task lists accept `external_system`, `external_id` and `external_realm`. All that are sent must match the same link.
- **Service principals.** API keys of service principals can use these endpoints within the permissions of their role.
- **Outbound webhooks.** New events `ticket.external_link.*`, `project.external_link.*` and `project.task.external_link.*`, each with `added`, `updated` and `removed`. Their `external_link` block carries the system, `realm`, `url` and `external_status`; see [External Link Events](api-rate-limiting-and-webhooks.md#external-link-events). A change of `last_synced_at` alone sends no `updated` event.
- **Inbound webhooks.** The action that creates a project task accepts `external_system`, `external_realm`, `external_url` and `external_status`. When `external_system` is mapped next to `external_id`, the task gets a visible `origin` link. The action that updates a task's status accepts `external_status` and keeps it current on that link. When the same webhook delivers a record it has already created a task for, it answers with success and creates nothing. When the record is the `origin` or `mirror` of any other task, the event is refused and no task is created.
- **Search.** Global search finds a project or a task by the id of its origin or mirror link, for example `OPS-42`. Client portal users cannot find or see these ids.
- **Built-in systems.** `trello`, `asana`, `linear` and `azure_devops` are new system keys. Send a `url` with an Azure DevOps work item: no address is generated for it.

**Migration note:** Inbound webhooks that do not map `external_system` behave as before, and tasks they created earlier do not get links. A webhook endpoint with a saved `payload_fields` list receives `external_link` only after it is added to the list.

## 2026-12-31 — Vendors and vendor price lists

**New endpoints:** `GET`/`POST /api/v1/inventory/vendors`, `GET`/`PUT /api/v1/inventory/vendors/{vendorId}`, `POST /api/v1/inventory/vendors/{vendorId}/deactivate`, `GET /api/v1/inventory/vendors/{vendorId}/products`, `PUT`/`DELETE /api/v1/inventory/vendors/{vendorId}/products/{serviceId}`

- **Permissions.** `vendor:read`, `vendor:create` and `vendor:update`. Deactivating a vendor and every price list write, `DELETE` included, need `vendor:update`.
- **List.** Active vendors by name. `search` filters by name; `include_inactive=true` adds inactive ones.
- **Names** are unique per tenant, ignoring case. A duplicate on create or rename returns `409` with `existing_vendor_id` and `existing_vendor_name` in the details.
- **Deactivation.** `POST …/deactivate` and `PUT` with `is_active: false` return `409` while the vendor has a draft, open or partially received purchase order, and none of the other fields in the request are saved. `is_active: true` reactivates.
- **Price list `PUT`** creates or updates one entry. An omitted field keeps its stored value; `null` clears `vendor_sku`, `unit_cost` (integer minor units) or `lead_time_days`. `is_preferred` and `cost_currency` do not accept `null`. A new entry without `cost_currency` takes the currency most of the vendor's priced entries use, then the tenant's configured currency. If there is neither, the request returns `400` (`cost_currency_required`). `is_preferred: true` moves the product's preferred mark to this vendor.
- **Price list `DELETE`** returns `200` with `removed`, which is `false` when there was no entry.

## 2026-12-31 — Assets can only be linked to tickets of the same client

**Affected endpoints:** `POST /api/v1/tickets` (`asset_ids`), `POST /api/v1/tickets/from-asset`, `POST /api/v1/tickets/{id}/assets`

These endpoints only checked that the asset existed in the tenant, so an asset of one client could be linked to another client's ticket.

**Changes:**

- **Same client.** An asset that belongs to a different client than the ticket returns `400` (`VALIDATION_ERROR`). On the create endpoints no ticket is created.
- **Record access.** The caller must be allowed to read the asset. One they may not read is answered exactly like one that does not exist: `404` on `from-asset` and `{id}/assets`, `400` on `POST /tickets`.
- **Existing links** are not changed.

## 2026-12-31 — Changing a quote's client matches its tax to the new client

**Affected endpoints:** `PUT /api/v1/quotes/{id}`

Changing `client_id` used to move a quote to the new client but keep the old client's tax areas on its lines, so tax was charged at the old client's rate.

**Changes:**

- **Drafts only.** A different `client_id` on a quote that is not a `draft` returns `409` and nothing is saved. Previously the quote was recalculated. Sending the same `client_id` is not a change.
- **Tax areas.** A line whose `tax_region` belonged to the old client, or to one of its locations, is resolved again for the new client. Any other `tax_region` is kept.
- **Locations.** A line `location_id` that the new client does not own refuses the change with `400`. See the 2027-01-01 entry on quote content.
- **Report.** When the client changed, the response carries `tax_area_changes`: `changed` (`quote_item_id`, `from`, `to`) and `kept` (`quote_item_id`, `tax_region`). To override either result, update the line's `tax_region`; `null` means automatic. Values the caller may not see are `null`.
- **Clearing the client** counts as a change: the old areas and all line locations are released and tax becomes 0 until a client is set.

**Migration note:** An integration that changes the client of a sent or approved quote now gets a `409`.

## 2026-12-31 — A quote line's product description can be written

**Affected endpoints:** `POST /api/v1/quotes/{id}/items`, `PUT /api/v1/quotes/{id}/items/{itemId}`

`catalog_description`, the product description printed under a quote line, used to be a server-captured snapshot that was ignored when sent. It is now accepted (string, up to 4000 characters, or `null`) so an integration can edit it for one quote or refresh it to the product's current catalog text.

**Changes:**

- **When it is honoured.** Only on a catalog-backed line: `service_id` set, and not changed by the same request. Custom, discount and deleted-product lines ignore it. Omitting the key leaves the stored text unchanged.
- **Derived flag.** The server sets `catalog_description_edited` to `true` when the saved text differs from the product's current catalog text. Callers cannot set it; a value sent in the body is dropped. Writing the product's current text resets the line to match the product.
- **Product changes.** Changing or clearing `service_id` captures the new product's text and resets the flag, as before.
- **Copies.** Duplicating a quote, revisions and quote templates keep the edited text and the flag.

## 2026-12-31 — A custom rate stored only on a bundled service is refused

**Affected endpoints:** `POST /api/v1/contract-lines/{id}/services`, `PUT /api/v1/contract-lines/{id}/services/{serviceId}`, `POST /api/v1/contract-lines/bulk/add-services`, `POST /api/v1/contract-lines/{id}/copy`, `POST /api/v1/client-contract-lines`

Billing prices a fixed-fee bundle from the line rate, the contract assignment rate, the members' `base_rate`, or the catalog. It never reads a bundled member's own `custom_rate`, so a price stored only there was silently ignored.

**Changes:**

- **Refusal.** A write that would leave such a rate returns `400` with code `BUNDLED_SERVICE_RATE_NOT_ALLOWED`. The check runs inside the same transaction, so nothing from the refused request is saved. Set the bundle price on the contract line instead.
- **Still accepted:** a line rate with member shares, a member `base_rate`, per-unit pricing, products, hourly and usage services, clearing a rate, and resending an unchanged stored rate.
- **Assigning a line to a client.** On `POST /client-contract-lines`, member rates that only repeat a catalog price are cleared on the copied line, and no price is stored in their place, so the contract keeps following the catalog. A member rate that is a chosen price refuses the whole request.
- **Copies.** Copying a line that already carries an ignored member rate is refused.

## 2026-12-30 — Invoice and service reads carry empty tax provider fields

**Affected endpoints:** REST reads that return whole invoice or service rows

Schema groundwork for outside tax providers adds `tax_provider` to invoices and `provider_tax_code` to services. Nothing sets them yet, so responses that return whole rows now include `tax_provider: null` or `provider_tax_code: null`. No request accepts them yet.

## 2026-12-29 — External links are identified by site as well; the lookup can answer `ambiguous_external_link`

**Affected endpoints:** `GET /api/v1/tickets/by-external-link`, `GET /api/v1/tickets`, `POST /api/v1/tickets/{id}/external-links`, `PATCH /api/v1/tickets/{id}/external-links/{linkId}`

An external record is now identified by system, `realm` (the site: Jira host, `owner/repo`) and `external_id` together, so the same key on two sites can be linked to two tickets.

**Changes:**

- **Lookup.** `GET /tickets/by-external-link` accepts `realm`, compared exactly; an empty `realm=` finds links without a site. Without `realm`, a record linked to different tickets on different sites returns `409` with code `ambiguous_external_link` instead of the oldest ticket: repeat the call with `realm`.
- **List filter.** `GET /tickets` accepts `external_realm`, matched on the same link as `external_system` and `external_id`. Unlike the lookup, an empty `external_realm=` is ignored. When the caller's policy hides link fields, these filters match nothing.
- **Site from the URL.** A create request with a recognised `url` and no `realm` now stores and returns the realm the URL names: `https://github.com/acme/one/issues/42` with `external_id` `42` gives `acme/one`. This applies wherever a link is created, including `external_links` on ticket and comment create and links of ticket templates. The URL must match the system's URL template and carry the same `external_id`; otherwise `realm` stays `null`. A `realm` in the request is kept as sent. Existing links are not rewritten: one stored earlier without a site still returns `realm: null`, but the duplicate check and the lookup treat it as on the site its `url` names. `external_realm` on `GET /tickets` compares the stored realm only, so it does not find such a link.
- **Conflicts.** A refused duplicate or second origin link on the external-links endpoints returns `409` with code `duplicate_external_link` or `origin_exists`; it used to be `400`.

## 2026-12-28 — A client's default contact group

**Affected endpoints:** `POST /api/v1/tickets`, `POST /api/v1/tickets/from-asset`; `/api/v1/clients/{id}/contact-groups` and `/api/v1/clients/{id}/contact-groups/{groupId}`; `GET /api/v1/clients`, `GET /api/v1/clients/{id}`; `/api/v1/boards`

**Changes:**

- **Contact groups.** Group create and update accept `is_client_default`, and group responses carry it. A client has at most one default: `true` moves it to this group, `false` removes it if this group holds it. An update that leaves the field out changes nothing.
- **New tickets.** When a client has a default group and `contact_group_id` is left out of a ticket create, the ticket is shared with that group: its members get the ticket emails and can open the ticket in the client portal. Send `null` for no group; a group you name always applies. Imports with `entered_at` and tickets created by client portal users never take the default. Existing tickets do not change.
- **Boards.** Board create, update and responses carry `use_client_default_contact_group` (default `true`). While it is `false`, new tickets on the board do not take the client's default group.
- **Clients.** Client responses carry the read-only `default_contact_group_id`.
- **Deleting a group.** A client's default group is refused with `409` like any group in use, and the details include `is_client_default`.

**Migration note:** No client has a default group until somebody sets one, so nothing changes before that. After that, an integration that must create tickets without a group should send `contact_group_id: null`.

## 2026-12-28 — The billing cycle of a billing profile is applied

**Affected endpoints:** `POST /api/v1/clients/{id}/billing-profiles`, `PATCH`, `PUT /api/v1/clients/{id}/billing-profiles/{profileId}`; every write of a contract line with `cadence_owner: client`; the periods returned by `GET /api/v1/invoices/billable-periods`; `POST /api/v1/clients/{id}/merge/preview`, `POST /api/v1/clients/{id}/merge`

**Changes:**

- **Lines bill on their profile's cycle.** `billing_cycle` of a billing profile was stored but not used. A contract line that follows the client's billing schedule is now billed on the cycle of the profile whose invoice carries it: its own profile when that one has `bills_separately`, otherwise the client's default profile. `null` uses the client's billing cycle, as before. Lines with `cadence_owner: contract` keep their own frequency.
- **The rate is per period.** A line charges its rate once per period, whatever the length. Moving a profile from monthly to quarterly does not multiply the rate by three.
- **Changing the cycle.** Billed periods are kept and unbilled ones are rebuilt. When the last billed day falls inside a period of the new cycle, the next period starts on that day. It is shorter than a full cycle and still charges the full rate. The same happens when a line or contract moves to a profile on another cycle, and when a profile is archived, made default or stops billing separately. The shorter period also applies to a change of the client's own billing cycle, which used to fail in that case.
- **Frequency check.** The `billing_frequency` of a client-cadence line must match the cycle the line bills on. Creating, updating, copying or assigning a line now compares it with the profile's cycle instead of the client's, including a `billing_profile_id` sent in the same request. A mismatch is refused as before; `clientBillingCycle` in the error names the cycle to match. When a profile's cycle changes, the stored frequency of its lines changes with it, if it matched before. The same happens when a line moves to a profile on another cycle: leave `billing_frequency` out or send the new cycle. A request that also sets `cadence_owner: contract` keeps the `billing_frequency` it sends, or the line's stored one when it sends none.
- **Client merge.** A merged client's default profile is no longer a default, so its cycle applies only if it bills separately. Lines that bill on another cycle after the merge keep their rate per period, and their unbilled periods are rebuilt in the same call. The same goes for two clients with different billing cycles. The merge preview lists these lines in the new `billingCycleChanges`.
- **Work outside a contract.** Approved time and usage without a contract line are listed once by `GET /api/v1/invoices/billable-periods`, in the period of the profile that invoices them. With a monthly client and a quarterly profile they were listed twice.
- **Checks.** A value that is not a billing cycle returns `400`.

**Migration note:** Billing cycles that are already stored on billing profiles start to apply. Review them with `GET /api/v1/clients/{id}/billing-profiles`, and set `billing_cycle` to `null` where the profile should keep following the client. The stored `billing_frequency` of their lines is not changed. Lines where it differs from the cycle that now applies are listed on the billing dashboard.

## 2026-12-28 — List, preview and generate one invoice per billing profile

**Affected endpoints:** new `GET /api/v1/invoices/billable-periods` and `GET /api/v1/contracts/{contractId}/billing-trace`; `POST /api/v1/invoices/preview`, `POST /api/v1/invoices/generate`

**Changes:**

- **Billable periods.** `GET /api/v1/invoices/billable-periods?client_id=…` lists the uninvoiced periods of one client, one entry per invoice, so a client with several separately billing profiles gets one entry per profile and window. An entry names its billing profile and lines and carries `selector_inputs`, ready to post to preview and generate. `from` and `to` bound the service periods; `to` defaults to today, and a later date also lists upcoming invoices. Approved time and usage outside a contract are part of the entry of the profile that invoices them; for them `from` and `to` compare with the end of the invoice window. Requires `billing:read`.
- **Several lines on one invoice.** Preview and generate accept `selector_inputs`, an array of obligations for one invoice, as an alternative to the single `selector_input`. Send exactly one of the two. A selection that combines different billing profiles is refused with `400`.
- **Preview names the profile.** A successful preview returns `billing_profile` (`billing_profile_id`, `name`).
- **Billing trace.** `GET /api/v1/contracts/{contractId}/billing-trace` shows which profile each active line is invoiced on and why. It works for draft contracts, which have no periods or amounts yet. Requires `billing:read`.
- **Documented request body.** The OpenAPI description of the preview and generate body lacked `scheduleKey` and `periodKey`, which are required for lines on the client's billing schedule. It now comes from the schema the endpoints use.

## 2026-12-28 — Contract lines and client locations accept a billing profile

**Affected endpoints:** `POST /api/v1/contracts`, `GET /api/v1/contracts/{contractId}`, `POST /api/v1/contracts/{contractId}/contract-lines`, `GET`, `PUT /api/v1/contract-lines/{id}`, `POST /api/v1/contract-lines/{id}/copy`, `PUT /api/v1/contract-lines/bulk/update`, `POST /api/v1/contract-line-templates/{id}/create-contract-line`, `GET`, `POST /api/v1/client-contract-lines`, `GET`, `POST`, `PUT /api/v1/clients/{id}/locations`

**Changes:**

- **Contract lines.** `billing_profile_id` says which billing profile a line's charges are invoiced on. It can be sent wherever a line is updated, attached to a contract, copied or created from a template, and is returned by every read, including `contract_lines[]` of a contract. `null` clears it: the line then follows the contract's billing profile, and after that the client's default.
- **Copies.** A copied line keeps the source line's profile unless the request names another one or `null`.
- **Locations.** `default_billing_profile_id` pre-fills the profile on new tickets and assets at the location. It does not move contract charges.
- **Checks.** The profile must belong to the same client and be active, otherwise `400`. A line that is on no contract has no client, so a profile on it is refused with `400`. A value that is already stored is not checked again, so records on a since-archived profile stay editable.

**Migration note:** `billing_profile_id` in the body of `PUT /api/v1/contract-lines/{id}` and `default_billing_profile_id` in a location body used to be dropped silently while the call answered `200`. They now take effect. Remove them from the body if a change is not intended.

## 2026-12-28 — Client billing profiles can be managed over REST

**Affected endpoints:** `POST /api/v1/clients/{id}/billing-profiles`, `GET`, `PATCH`, `PUT` and `DELETE /api/v1/clients/{id}/billing-profiles/{profileId}`

**Changes:**

- **Create.** `POST` takes a `name` and, in the same call, any billing setting: `bills_separately`, bill-to name and location, billing contact and email, tax fields, PO fields, delivery method, invoice template, billing cycle, payment terms, preferred payment method and `no_invoice_copies`. Only profiles with `bills_separately` get their own invoice.
- **Change.** `PATCH` (and `PUT`, which behaves the same) renames, changes settings, archives (`is_active: false`), restores (`is_active: true`) and makes default (`is_default: true`), in any combination. An omitted field is untouched; `null` goes back to inheriting from the client.
- **Default rules.** A client always has exactly one default profile. Archiving or deleting the default, making an archived profile the default, and `is_default: false` return `409`.
- **Delete.** Only an unused profile can be deleted. Otherwise the answer is `409` with `error.details.references`; archive the profile instead.
- **Checks.** Unknown fields return `400`. A location or contact of another client, or a template of another tenant, returns `400`. A profile of another client returns `404`.
- **Permissions.** Writes need `client:update`. A body with a billing setting also needs `billing:update`, as on the client itself.

**Migration note:** Reading billing profiles without `billing:read` now returns only the id, client, name, default and active flags, `bills_separately` and timestamps. The billing settings are left out, as they already are on the client. Give the API key user `billing:read` to keep them.

## 2026-12-28 — Vendor bills over REST

**Affected endpoints:** `GET`, `POST /api/v1/inventory/vendor-bills`, `GET /api/v1/inventory/vendor-bills/{billId}`, `POST /api/v1/inventory/vendor-bills/{billId}/status`, `GET /api/v1/inventory/vendor-bills/aging`, `POST /api/v1/inventory/purchase-orders/{poId}/vendor-bills`

**Changes:**

- **New resource.** Integrations can now record what a vendor charged for purchased stock. List bills (filter by `status`, `vendor_id` or `po_id`), fetch one bill with its lines and, for bills linked to a purchase order, its variance against the value received, and create a bill directly with `vendor_id`, `bill_number` and optional `lines`. Permissions use the existing `vendor_bill` resource.
- **Bill from a purchase order.** `POST /api/v1/inventory/purchase-orders/{poId}/vendor-bills` opens a draft whose lines are the quantities received so far on that order at the order's unit costs. It fails if nothing has been received. The bill always takes the order's currency; a `currency_code` that differs returns `400`.
- **Linked orders must belong to the vendor.** A directly created bill with a `po_id` from a different vendor returns `400` at `po_id` and writes nothing. A bill number already used for the same vendor is refused.
- **Status lifecycle.** Bills start as `draft`. `POST .../status` moves `draft` to `open` or `void` and `open` to `paid` or `void`; `paid` and `void` are final, and any other move is refused. Opening a bill queues it for accounting export once the change commits.
- **Aging.** `GET /api/v1/inventory/vendor-bills/aging` returns every draft and open bill ordered by due date, with its vendor, total, currency and `days_overdue`.

## 2026-12-28 — Purchase orders can be created and changed over REST

**Affected endpoints:** `POST /api/v1/inventory/purchase-orders`, `DELETE /api/v1/inventory/purchase-orders/{poId}`, `POST /api/v1/inventory/purchase-orders/{poId}/lines`, `PUT` and `DELETE /api/v1/inventory/purchase-orders/{poId}/lines/{lineId}`, `POST /api/v1/inventory/purchase-orders/{poId}/submit`, `POST /api/v1/inventory/purchase-orders/{poId}/cancel`

**Changes:**

- **Writes, not just reads and receiving.** Procurement tools can now raise and manage orders through the API instead of only listing them and receiving against them. The writes use the existing `purchase_order` permissions and publish the same inventory events as the screens after the change commits.
- **Create a draft.** `POST /api/v1/inventory/purchase-orders` takes `vendor_id` and optional `currency_code`, `order_date`, `expected_date`, `ship_to_location_id`, `notes` and `lines` (`service_id`, `quantity_ordered`, optional `unit_cost` in minor units and `cost_currency`). The order currency is the explicit `currency_code` if given; otherwise the currency of the vendor's priced offer for the first line service that has one, in request order; otherwise the tenant's configured currency. If none resolves, the request fails with a field-level `400` at `currency_code`.
- **Edit lines.** Lines can be added and edited until the order is fully received or cancelled. A line that has already received stock cannot be removed.
- **Submit.** Only a draft with at least one line, all in the order's currency, can be submitted; submitting moves it to `open`. Stock can be received only after submission.
- **Cancel and delete.** An order can be cancelled until any stock has been received against it; cancelling an already cancelled order changes nothing. Only drafts can be deleted, and a successful delete returns `204`.

## 2026-12-27 — Time sheets ignore scalar notes on create and update

The OpenAPI schemas for `POST /api/v1/time-sheets` and `PUT /api/v1/time-sheets/{id}` now list only supported request fields. Clients can still send scalar `notes` with valid requests. The API ignores the value and never saves or returns it. A permitted PUT containing only that field returns the current sheet.

Use `approval_notes` on the approval endpoint or post free-form comments to `/api/v1/time-sheets/{id}/comments`. The `notes` array in detailed responses continues to show submission and approval history.

## 2026-12-26 — Contact groups say whose service requests their members see

**Affected endpoints:** `/api/v1/clients/{id}/contact-groups` and `/api/v1/clients/{id}/contact-groups/{groupId}` (create, read, list, update, delete)

**Changes:**

- **New optional field.** Group create and update accept `service_request_scope`: `contact` (the member's own requests and those of their direct and indirect reports), `group` (also those of the other members of the group) or `client` (every request of the client). A new group gets `contact`; an update that leaves the field out keeps the stored value.
- **Independent of the limit.** Unlike the boards and the other scopes, it is stored and applied also when `limits_portal_visibility` is `false`.
- **Reading.** Group responses carry `service_request_scope`.
- **Deleting a group.** The details of the `409` answer include `service_request_scope`: with `group` or `client`, the members lose the requests the group shared with them.

## 2026-12-25 — Project tasks: deletes refused when time is logged, new task webhook events

**Affected:** `DELETE /api/v1/projects/tasks/{taskId}`, `DELETE /api/v1/projects/{id}/phases/{phaseId}`; project webhooks

**Changes:**

- **Deletion with logged time.** Deleting a task that has time entries, or a phase with any such task, now fails with `409` and changes nothing. A successful delete removes the task's comments, checklist items, resources, dependencies, ticket links and tags with it.
- **New webhook events.** `project.task.unassigned`, `project.task.deleted`, `project.task.comment.added`, `project.task.comment.updated` and `project.task.comment.deleted`. `project.task.deleted` carries a snapshot of the task as it was before deletion, and one is sent per task when a phase or project is deleted. In co-managed workspaces only comments on explicitly shared threads are delivered. See [Project Webhooks](api-rate-limiting-and-webhooks.md#project-webhooks).
- **Every write path publishes.** Task events now fire for changes made through REST, the screens, My Activities, workflows, inbound webhooks, imports, templates and cascades. A patch that changes nothing, or only reorders tasks inside a status, sends nothing. A by-product assignee change (template applied, removed user's tasks reassigned, time logged on an unassigned task) sends `project.task.created` or `project.task.updated` without `project.task.assigned`.
- **Inbound webhooks.** Mappings that create a record with an external ID no longer fail on upsert.

**Migration note:** Integrations that delete tasks or phases should handle `409` by leaving the task in place or removing its time entries first. Subscribers that react to `project.task.assigned` will no longer see it for by-product assignee changes.

## 2026-12-24 — Contact group endpoints; a contact can be in several groups

**Affected endpoints:** new `/api/v1/clients/{id}/contact-groups` (`GET`, `POST`), `/api/v1/clients/{id}/contact-groups/{groupId}` (`GET`, `PUT`, `DELETE`), `/api/v1/clients/{id}/contact-groups/{groupId}/members` (`GET`, `POST`, `PUT`), `/api/v1/clients/{id}/contact-groups/{groupId}/members/{contactId}` (`DELETE`), `/api/v1/contacts/{id}/contact-groups` (`GET`, `PUT`); contact responses

**Changes:**

- **New endpoints.** Contact groups and their members can be managed over the API. Reads need `contact:read`, writes `contact:update`.
- **Fields.** A group has `name`, `description`, `limits_portal_visibility`, `board_ids`, `ticket_scope`, `asset_scope` and `project_scope`. A group created over the API starts with `limits_portal_visibility: false`. The boards and the three scopes apply only while it is `true`. An update keeps the fields it leaves out.
- **Members.** `POST …/members` adds `contact_ids`, `PUT …/members` replaces the set, and `DELETE …/members/{contactId}` removes one. `PUT /api/v1/contacts/{id}/contact-groups` replaces a contact's `group_ids`. A contact can be in several groups, but contacts and groups must belong to the same client, otherwise the request answers `400`. A request may name at most 500 IDs.
- **Contact responses** carry `contact_groups` (`group_id`, `name`, `limits_portal_visibility`).
- **Deleting a group** that is in use answers `409` with the impact in `details`. Repeat it with `force=true` to delete it anyway.

## 2026-12-24 — Tickets can be shared with a contact group

**Affected endpoints:** `GET`, `POST` and `PUT /api/v1/tickets`, `DELETE /api/v1/clients/{id}/contact-groups/{groupId}`

**Changes:**

- **New optional field.** Ticket create and update accept `contact_group_id`, one of the contact groups of the ticket's client; `null` removes it. It sits next to `contact_name_id`, which stays the requester. A group of another client is refused with `400` against `contact_group_id`.
- **Client change.** Moving a ticket to another client removes its contact group unless the same request sets one of the new client.
- **Reading.** Ticket responses carry `contact_group_id` and `contact_group_name`, and the list accepts a `contact_group_id` filter. Callers signed in as client portal users never receive either field.
- **Client portal callers.** A portal user who is in a ticket's contact group now also receives that ticket from the list and by id, on the boards that user may see, even when their group limits them to their own tickets. The group fields stay hidden from them.
- **Deleting a group.** A group that is on tickets now needs `force=true`: without it the delete answers `409`, and the details include `ticket_count`. With it, the group is removed from those tickets.

## 2026-12-24 — Ordered quote import: free-text lines, a discount on the whole order, and a new ticket for materials

**Affected endpoint:** `POST /api/v1/quotes/import-ordered`

**Changes:**

- **Free-text lines.** A line can be `custom: true` instead of naming a `service_id` or a `product`. It stays on the accepted quote (`not_converted` code `one_time_service`). A recurring line cannot be `custom`.
- **Whole-order discount.** An optional top-level `discount`, with the same shape as a line discount, applies to the whole order on top of the discounts of its lines. A fixed discount larger than the order total returns `400`.
- **New ticket for materials.** With `one_time_products: "ticket_materials"`, `options.new_ticket` (`board_id`, optional `title`) opens a ticket for the order instead of using an existing `ticket_id`. It needs `ticket:create`. The response returns it as `ticket`, and a repeat returns the same ticket.
- **Refused win.** When open commitments keep the opportunity from being won, the `opportunity` step carries `refusal` (`code: "open_commitments"`, `count`) next to its English `reason`.
- **Unchanged.** Requests that were valid before behave as before. The response has one new top-level field, `ticket`, which is `null` unless a ticket was opened.

## 2026-12-24 — Removing a contract line works again; contract-line calls check billing permissions

**Affected:** `DELETE /api/v1/client-contract-lines/{id}`; `PUT /api/v1/contract-lines/{id}/activation`; `PUT /api/v1/contract-lines/{id}`; `PUT /api/v1/contract-lines/bulk`; `GET /api/v1/contract-lines/{id}/usage-metrics`; `POST /api/v1/contract-line-templates`; `POST /api/v1/contract-line-templates/{id}/create-contract-line`; permissions on `/api/v1/contract-lines/*`, `/api/v1/client-contract-lines/*`, `/api/v1/contract-line-templates/*`, `GET /api/v1/contracts`, `/api/v1/contracts/{contractId}/contract-lines/*`, `GET /api/v1/billing-analytics/overview` and the deprecated `/api/v1/company-contract-lines/*`

Removing a contract line, usage metrics and the two template calls always failed with `500`.

**Changes:**

- **Remove a contract line.** The call returns `204` and deactivates the line; its uninvoiced service periods and its scheduled prepaid block are cancelled. It returns `409` and changes nothing when the line is invoiced through a later date, when a service period with a fee has ended and is not invoiced, when its bucket of hours has usage in a period that has not ended, or when its contract has more than one active assignment for the client. `error.details.reason` is `INVOICED_THROUGH`, `UNBILLED_PERIODS`, `ACTIVE_BUCKET_USAGE` or `SHARED_BY_ASSIGNMENTS`; all but the last also carry `error.details.date`. A finished period whose draft invoice was deleted counts as not invoiced. Invoice the finished periods first, or send `?discard_unbilled_periods=true` to remove the line and give up their fees for good. The fee of a period that is still running and not invoiced is cancelled with the line. An unknown line returns `404`. A line that is already inactive returns `204`. Approved time and usage already assigned to the line and not yet invoiced do not block the removal and are not billed while the line is inactive; Billing > Automatic Invoices lists them. To bill them, invoice the period before removing the line, or activate the line again. Prepaid hours already paid for on the line stay usable: they cover work on its services that no active contract line covers, until they are used up or expire, and only the minutes beyond them are charged. New time and usage no longer attach to a removed line. A time entry that names one in `contract_line_id` is refused with `contract_line_not_eligible`, and work that no other line covers is saved without a contract line.
- **Activate or deactivate a contract line.** `PUT /api/v1/contract-lines/{id}/activation` now updates the invoicing schedule too: deactivating cancels the uninvoiced service periods and the scheduled prepaid block, and activating schedules them again. Every period the line was active in for at least a part is then invoiced; the fees of periods that began and ended while it was inactive are not. Lines deactivated before this release have no recorded deactivation date: the day the line was last changed counts instead, so if it was edited while inactive, periods that began before that edit are invoiced too. Deactivating returns `409` for the same reasons as removing the line, and only the removal call accepts `discard_unbilled_periods`. Changing `is_active` through `PUT /api/v1/contract-lines/{id}` or the bulk update does the same, and prepaid hours already paid for stay usable as described above. A caller outside the client scope of the line's contract gets `403` from the activation call, and from the other two when they deactivate the line.
- **Permissions.** These calls accepted any valid API key. The user of the key now needs `billing:read` to read, `billing:create` to create, copy, assign or attach, `billing:update` to change a line, its services, configuration or activation, and `billing:delete` to delete, unassign or detach. Without it the call returns `403`. Check the role of the user behind each integration key.
- **Usage metrics.** The response reports minutes only: `billable_usage`, `usage_by_service`, `usage_by_user`, `bucket_minutes_used` and `overage_usage`. `total_usage` and `cost_breakdown` are gone. The window includes `period_start` and excludes `period_end`; `period_start` defaults to 30 days before `period_end`.
- **Create a template.** A template is now a Contract Line Preset and appears in the product as one. The body accepts `base_rate` for Fixed templates, and rates are whole minor units (cents). `default_rate` is required for services on Hourly templates. `template_description` and `is_public` are ignored.
- **Create a line from a template.** `contract_id` is required and names the client contract that gets the line. `contract_line_name` is optional and defaults to the template name. `modify_rates` changes the base rate and service rates of the template, not bucket overage rates or prepaid block prices. The body accepts `divergent_frequency_resolution`.

## 2026-12-24 — Time sheets: submit uses `time_sheet:submit`, UTC offsets are accepted, comments have their own endpoints

**Affected endpoints:** `POST /api/v1/time-sheets/{id}/submit`, `PUT /api/v1/time-sheets/{id}` with `approval_status: "SUBMITTED"`, new `GET` and `POST /api/v1/time-sheets/{id}/comments`, `/api/v1/time-entries` (create, update, bulk, list, export, stop-tracking), `POST /api/v1/stopwatch/{id}/log`, `GET /api/v1/time-sheets`

**Changes:**

- **Submit permission.** Submitting a time sheet requires `time_sheet:submit`, as in the UI, instead of `time_sheet:update`. A role with only `time_sheet:update` now gets `403`; a role with only `time_sheet:submit`, such as the default Finance role, can use `/submit`. `PUT` still requires `time_sheet:update` for the request itself.
- **Submitting for someone else.** `/submit` now also accepts another user's sheet when the caller could submit it in the UI: `time_sheet:approve` or `time_sheet:manage`, plus either `time_sheet:read_all` or being that user's manager. Before, only the owner could submit. `PUT` additionally keeps its own rule that changing another user's sheet requires `time_sheet:manage`.
- **Co-managed seat technicians** cannot submit time sheets over the API, as in the UI (`403`).
- **UTC offsets.** Date-times can be sent with `Z` or a numeric offset, for example `2026-10-19T20:00:00-04:00`. This covers `start_time` and `end_time` on time entries, stop-tracking and stopwatch log, the `start_time_*` and `end_time_*` filters, and the `submitted_*` and `approved_*` time sheet filters. In a query string, encode `+` as `%2B`. A date-time without a zone is still rejected. Responses stay in UTC, and an entry's `work_date` still follows the user's profile time zone, not the offset sent.
- **Comments.** `GET /time-sheets/{id}/comments` lists a sheet's comments and `POST` with `{ "comment": "..." }` adds one in any approval status, without submitting. Both require `time_sheet:read`. The owner can always comment; for another user's sheet, reading follows the delegation rule above and adding also requires `time_sheet:approve`. `is_approver` is never `true` for a comment on the caller's own sheet.
- **Unchanged.** `notes` sent on `PUT /time-sheets/{id}` is still ignored. Use the comments endpoint for free-form text.

**Migration note:** If an integration submits time sheets with a custom role, make sure the role has `time_sheet:submit`.

## 2026-12-23 — Error messages and API descriptions use sentence case

**Affected:** human-readable `message` text in REST error responses; OpenAPI and MCP tool descriptions; notification emails

The product UI moved to sentence case ("Create ticket", "General settings", "MCP server"), and server messages that name screens or controls were updated to match.

**Changes:**

- **Error text.** Validation and API error messages that name a screen or field now use the new casing. For example, `DELETE /api/v1/clients/{id}` on the default client returns `400 VALIDATION_ERROR` with the message `Cannot delete the default client. Please set another client as default in General settings first.`, and the `FETCH_HOST_NOT_ALLOWED` message now points to `Settings > MCP server > Allowed download hosts`.
- **Codes are unchanged.** Error codes (such as `VALIDATION_ERROR` and `FETCH_HOST_NOT_ALLOWED`), HTTP statuses, field paths and response shapes did not change. A client that matches on the exact `message` string, or compares it case-sensitively, must be updated; match on the error code instead.
- **Descriptions.** Generated OpenAPI and MCP tool descriptions use the same casing. Only wording changed, not parameters or schemas.

## 2026-12-22 — Invoice copy recipients

**New endpoints:** `GET` and `PUT /api/v1/clients/{id}/invoice-copy-recipients`, `GET` and `PUT /api/v1/clients/{id}/billing-profiles/{profileId}/invoice-copy-recipients`

A client can now have people who get a copy (Cc) of its invoice emails and payment receipts. The invoice is still addressed to the billing recipient.

**Changes:**

- `PUT` replaces the whole list, up to 10 recipients. Each entry is either a contact of the client (`contact_name_id`, optionally `contact_email_address` for one of the contact's additional addresses) or a plain address (`email`, optional `name`).
- A billing profile without its own list uses the client's list. `no_copies: true` with an empty list turns copies off for the profile. Omitting `no_copies` means `false`.
- A repeated or invalid address, a contact of another client, or an address the contact does not have returns `400` with a `code` in `details`, and the stored list is unchanged. The checks compare the address each entry resolves to, ignoring case.
- `GET` returns the current address of each recipient, and `status: "skipped"` with a `skip_reason` for one that cannot be sent to at the moment, such as an inactive contact.
- The lists are client billing data. Reading requires `client:read` and `billing:read`, changing requires `client:update` and `billing:update`; otherwise the request is refused with `403 FORBIDDEN`. A profile of another client returns `404`.
- Billing profile responses include `no_invoice_copies`.

## 2026-12-22 — Inbound webhooks return `503` and outbound deliveries are dropped for a suspended workspace

**Affected:** `POST /api/inbound/{tenantSlug}/{webhookSlug}`; inbound webhook test and replay; outbound webhook delivery

A workspace can now be held while an admin imports a full tenant export into it from Settings, in addition to the existing suspensions (for example a cancelled workspace).

**Changes:**

- **Inbound.** A request to a suspended workspace runs nothing and returns `503` with `{"error": "temporarily_unavailable"}` and `Retry-After: 3600`. Senders should retry later. Tests and replays of stored deliveries are recorded as failed with response status `503` instead of running.
- **Outbound.** Deliveries for a suspended workspace are dropped, not queued for later.

## 2026-12-22 — Webhook deliveries that wait no longer use up attempts; new `wait_expired` delivery status

**Affected:** outbound webhook delivery; `GET /api/v1/webhooks/{id}/deliveries` (status values and filter); `POST /api/v1/webhooks/{id}/retry-failed`

A delivery refused by the per-webhook outbound rate limit, or blocked by another delivery of the same event still in progress, used to count as a failed attempt. A burst could use up all five attempts without a request being sent, and the event was then dropped with no delivery log row.

**Changes:**

- Such a delivery now waits and keeps its attempt number. Waiting deliveries of one webhook are released one by one at its rate limit. Real delivery failures still follow the existing retry schedule.
- A delivery still held back after one hour is recorded with the new status `wait_expired`; `error_message` is `rate_limited` or `lease_held`. No request was sent for it. These rows do not count toward webhook statistics or the auto-disable window.
- `retry-failed` now re-queues `wait_expired` deliveries along with failed and abandoned ones. Clients that switch on delivery `status` should accept the new value.

## 2026-12-22 — MCP event subscriptions are stored as webhooks; `owner_kind` filter and `WEBHOOK_MANAGED_BY_MCP`

**Affected:** `GET /api/v1/webhooks`, `GET /api/v1/webhooks/analytics`, webhook records, `PUT`/`POST` operations on webhooks, delivery status values; new `GET`/`PUT /api/v1/mcp/events/settings` (Enterprise)

MCP clients can subscribe to ticket events through the remote MCP server (Enterprise, off until an Admin turns it on). Each subscription is a row of the outbound webhook system owned by the MCP client. See `docs/mcp-events.md`.

**Changes:**

- **List and analytics.** Subscriptions are left out by default, so existing callers see no change. `owner_kind=mcp` (every subscription) or `owner_kind=all` includes them; the list also accepts `mcp_user`, `mcp_agent` and `mcp_api_key`, and `owner_user_id` to list one user's subscriptions. Analytics for a single `webhook_id` ignore `owner_kind`.
- **Records.** Webhook records carry the read-only fields `owner_kind` (`tenant` for webhooks you create), `owner_user_id`, `expires_at` and `delivery_profile`.
- **Owner guard.** A webhook not owned by the tenant can only be paused or resumed (an update that changes only `is_active`) or deleted. Any other update, a test delivery or a retry returns `409` with `WEBHOOK_MANAGED_BY_MCP`.
- **Delivery log.** A delivery not sent because the owner no longer had access, or because the subscription had expired, is recorded with the status `skipped_access` and the reason in `error_message`.
- **Workspace switch.** `GET`/`PUT /api/v1/mcp/events/settings` (`{ "enabled": true }`) reads and changes whether MCP event subscriptions are allowed. Turning it off pauses every subscription; turning it on again resumes none.
- **Permission.** New `mcp_event:subscribe` permission (Enterprise, MSP-only), granted to the MSP Admin role.

## 2026-12-22 — Ticket webhooks no longer carry an outdated copy of the ticket

**Affected:** `ticket.*` outbound webhooks and MCP event subscriptions

A ticket event sent within a minute of another event for the same ticket could carry the ticket as it was before the change. For example, `ticket.closed` could arrive with `is_closed: false` and the old `status_name`. `event_filter` conditions were checked against the same outdated values.

**Changes:**

- `data` on every ticket event, and the values `event_filter` is checked against, are now read when the event is processed. `ticket.closed`, `ticket.status_changed` and `ticket.assigned` always show the close, status or assignee they report. Event names, fields and payload shape do not change.

## 2026-12-22 — `ticket.priority_changed`, `ticket.unassigned`, `ticket.reopened` and `ticket.sla_stage_breached` webhook events

**Affected:** outbound webhooks (`event_types`, `payload_fields.ticket`, `event_filter` conditions); `GET /api/v1/webhooks/events`; MCP `events/list`

**Changes:**

- Four new ticket events. Existing events and their payloads do not change, and a webhook receives the new events only after they are selected.
- New ticket payload fields, each sent only on the event it describes: `previous_priority_id`, `previous_priority_name`, `new_priority_id`, `new_priority_name`, `previous_assigned_to`, `previous_assigned_to_name`, `sla_policy_id`, `sla_policy_name`, `sla_stage`, `sla_target_at`, `sla_breached_at` and `sla_overdue_seconds`. `ticket.reopened` uses the existing `previous_status_id` and `previous_status_name`. A webhook with a saved ticket field list receives the new fields only after they are added to it.
- `ticket.sla_stage_breached` is sent when a ticket is closed after its resolution deadline, not when the deadline passes.
- Some changes do not send these events, such as a priority changed from the User Activities list. See "Transition Events" in `docs/api/api-rate-limiting-and-webhooks.md`.

## 2026-12-19 — `POST /api/v1/invoices/manual` returns the full invoice, billed to the selected billing profile

**Affected endpoint:** `POST /api/v1/invoices/manual`

The response to a REST manual invoice used to be assembled by hand and could differ from the same invoice created in the web app: it did not reflect who the invoice was billed to when a billing profile supplied the bill-to name or address.

**Changes:**

- **Response.** The `201` response is now the same full invoice view the web app uses for a manual invoice. `client.name` and `client.address` come from the selected billing profile's bill-to name and bill-to location when it has them, and `billing_profile_id` is the profile that was used.
- **Billing profile and terms.** The request field is `billingProfileId` (camelCase, like `clientId`; there is no `billing_profile_id` alias on this endpoint), and it must be a UUID. When it is omitted, the client's default billing profile is used. The due date and payment terms are resolved from that profile first, then from the client, so a client on `net_30` with a `net_7` default profile gets a due date 7 days out.
- **Errors.** A `billingProfileId` that does not belong to the client or is inactive returns `400` with `BILLING_PROFILE_NOT_FOUND`, and no invoice is created.

## 2026-12-18 — Import quotes already ordered in an outside quoting tool

**Affected endpoints:** new `POST /api/v1/quotes/import-ordered`; `GET /api/v1/quotes/{id}/convert/preview`, `POST /api/v1/quotes/{id}/convert`

A quote a client already ordered elsewhere previously had to be re-entered, sent and accepted again in Alga PSA. It can now be imported as already accepted, with its follow-on records.

**Changes:**

- **New import endpoint.** `POST /api/v1/quotes/import-ordered` creates a quote in the `accepted` status from an externally ordered quote. The body is strict (unknown keys return `400`) and takes `source` (`system`, `external_quote_id`, optional `external_number` and `url`), `client_id`, optional `contact_id` and `opportunity_id`, `currency_code`, `title`, optional `po_number`, `accepted_at` (ISO 8601 with offset, not in the future), `accepted_by` (`name` and/or `email`), 1–500 `lines`, and `options`. Each line has either a `service_id` or a `product` descriptor, a `description`, an integer `quantity`, `unit_price` (and optional `cost`) in minor units, an optional `discount` (`percentage` or `fixed`), and `is_recurring` with a `billing_frequency` on recurring lines only.
- **Options.** `one_time_products` (`sales_order`, `ticket_materials` with `ticket_id`, `project_materials` with `project_id`, or `none`), `recurring_lines` (`draft_contract` or `none`), `create_missing_products` (requires `product_service_type_id`; created products have no catalog price), and `win_opportunity` (requires `opportunity_id`).
- **Response.** `201` with `outcome: "imported"` on the first import. Repeating the same `source.system` + `source.external_quote_id` returns `200` with `outcome: "already_imported"` and writes nothing new; `content_differs` and `options_differ` report whether the repeat differs from the original. `complete: false` means a follow-on step failed unexpectedly, and sending the same quote again runs only what is missing. The response also returns the quote totals, `products_created`, `contract`, `sales_order`, `materials`, `opportunity`, a per-step `steps` outcome, `not_converted` lines and `warnings`. Fields hidden by the caller's quote read policy are hidden here too; if the caller cannot read the created quote, `quote` is `null` but the outcome is still reported so the caller does not retry.
- **Permissions.** Requires `billing:create` and `billing:update`, plus `service:create` (and `inventory:create` for serialized products) when creating products, `ticket:update` or `project:update` with record-level access for materials, and `opportunities:update` when an opportunity is linked. Client-portal users get `403`.
- **Decision record.** The acceptance is recorded with decision method `external`, the supplied `accepted_at`, and the `accepted_by` person as signer.
- **Conversion skips lines delivered as materials.** Quote lines already added to a ticket or project as materials are no longer converted to an invoice, a sales order or a contract, and `GET /quotes/{id}/convert/preview` lists them under `excluded_items`. The preview's `available_actions` can now include `sales_order`.

## 2026-12-15 — Asset chain-of-custody timeline; `checkout.accepted`, `checkout.declined` and `checkout.overdue` webhook events

**Affected:** new `GET /api/v1/assets/{id}/custody-history`; outbound webhooks (`event_types`, `payload_fields.checkout`); `GET /api/v1/webhooks/events`

**Changes:**

- **Chain-of-custody timeline.** `GET /api/v1/assets/{id}/custody-history` returns one read-only, ordered timeline of everything that happened to an asset's custody: checkout requests, approvals and rejections, check-outs and check-ins, check-in requests, acceptance requests and decisions, custody episodes and steps (opened, moved, handed off, shipped, returned, closed), receiving, delivery and deployment, and project staging. The response is `{ data: { entries: [...] } }` and is not paginated. Each entry has `entry_id`, `occurred_at`, `source` (`approval`, `checkout`, `acceptance`, `receiving`, `custody`, `delivery` or `staging`), `kind` (for example `checkout_requested`, `checked_out`, `acceptance_accepted`, `custody_moved`, `deployed`, `staging_installed`), display names for `actor`, `holder` and `location` (never ids), `holder_kind`, `ticket_number`, `note`, a human-readable `summary`, and `ref` pointing at the source row. Entries are ordered by `occurred_at`, then by `source` in the order listed above, then by source row id. It needs `asset:read` plus record-level access to the asset, and fields hidden by the caller's asset redaction policy are removed. An asset the caller cannot read returns `404`. The endpoint is available whether or not the `asset-checkout` UI flag is on.
- **`checkout.accepted` and `checkout.declined`.** A checkout of an asset or license seat to a contact or MSP user can now require acceptance by the holder. These events fire when that acceptance request is accepted or declined, with `acceptance_state` set to `accepted` or `declined`. A declined checkout stays open. New selectable checkout payload fields: `method` (`msp_marked`, `email_link` or `portal`), `signer_name`, `accepted_at` and `declined_at`. The signer's email, the agreement hash and the holder's comment are never delivered. Holder-facing accept and decline pages are not available yet, so today `checkout.accepted` comes from an MSP user's **Mark accepted** action.
- **`checkout.overdue`.** Fires once when an open checkout passes its expected check-in. A date-only deadline becomes overdue at the next midnight in the tenant's timezone, and a timed deadline at that instant. Changing the expected check-in on an open checkout re-arms it. It comes from the hourly date-trigger scan, so delivery can lag by up to about an hour.
- See "Checkout Events" and "Checkout Acceptance Webhooks" in `docs/api/api-rate-limiting-and-webhooks.md`.

## 2026-12-14 — Contract template lines get their own endpoints; recurring invoice preview and generate work for API keys; invoice items keep their unit

**Affected endpoints:** new `GET /api/v1/contract-templates`, `GET /api/v1/contract-templates/{templateId}`, `GET|PUT|PATCH /api/v1/contract-templates/{templateId}/lines/{templateLineId}`; `/api/v1/contract-lines` (list, `{id}`, delete, `{id}/fixed-config`); `POST /api/v1/invoices/preview`, `POST /api/v1/invoices/generate`; `POST /api/v1/invoices`, `PUT /api/v1/invoices/{id}`

A contract template's lines used to be reachable only as hidden rows under `/api/v1/contract-lines`, where editing them could drift from what the template editor showed. Recurring invoice preview and generation failed for API-key callers that held invoice permissions but not `billing:read`, and replacing invoice items dropped their unit of measure.

**Changes:**

- **Contract templates are a separate resource.** `GET /api/v1/contract-templates` lists templates (paginated, `page`, `limit` up to 100, optional `status` and `search`) and needs `billing:read`. `GET /api/v1/contract-templates/{templateId}` returns the template with its lines. `GET /api/v1/contract-templates/{templateId}/lines/{templateLineId}` reads one line, and `PUT` or `PATCH` on the same path updates it (needs `billing:update`). The update body is strict and accepts `template_line_name` (or `contract_line_name`), `billing_frequency`, `billing_timing`, `cadence_owner`, `base_rate` (or `custom_rate`), `enable_proration`, `billing_cycle_alignment`, `invoice_line_description`, `invoice_line_subtitle`, `minimum_billable_time`, `round_up_to_nearest` and `is_active`; sending both aliases with different values returns `400 VALIDATION_ERROR`. These are the same values the template editor in the web app reads and writes, including proration on Fixed template lines.
- **`/api/v1/contract-lines` no longer exposes template lines.** Listings leave them out. Reading, updating or deleting a template line through `/api/v1/contract-lines/{id}`, or reading its fixed configuration, returns `409 Conflict` with code `CONTRACT_TEMPLATE_LINE_USE_TEMPLATE_ENDPOINT`; the details carry `template_id` and `template_line_id`, and the message names the `/api/v1/contract-templates/...` path to use instead. Editing a client's contract lines never changes the source template.
- **Recurring invoice preview and generate.** Both endpoints now require `invoice:create` or `invoice:generate` (preview previously checked only `invoice:read`). For a delegated API key, both the key's principal and the effective user must hold the permission. The request runs with the API key's user context, so downstream billing steps such as tax-source resolution no longer fail with a nested `billing:read` check. A permission failure in preview returns `403` instead of a generic error.
- **Invoice items carry `unit_code` and `unit_label`.** Both are optional and nullable on items sent to `POST /api/v1/invoices` and `PUT /api/v1/invoices/{id}`. `unit_code` must be a known UN/ECE Rec 20 code (for example `C62` or `HUR`). When a value is omitted it is taken from the linked service in the catalog, and when neither is available the unit is `C62` / `Each`. Replacing a draft's items no longer resets their units.

## 2026-12-13 — `checkout.*` webhook events for requested checkouts and check-in requests

**Affected:** outbound webhooks (`event_types`, `payload_fields.checkout`, `event_filter.entity_types`); `GET /api/v1/webhooks/events`

**Changes:**

- New events `checkout.requested`, `checkout.approved`, `checkout.rejected` and `checkout.checkin_requested`, delivered with the `checkout` payload entity. `checkout_id` is always included; `event_filter.entity_ids` matches the checkout, asset or client.
- New selectable checkout payload fields: `requested_by_user_id`, `requested_at`, `approved_by_user_id`, `approved_at`, `rejected_by_user_id`, `rejected_at`, `rejection_note`, `checkin_requested_by_user_id`, `checkin_requested_at`.
- Approving or rejecting needs the new `asset_checkout:approve` permission. With the tenant's strict custody setting on (off by default), the holder of a checkout cannot check it in or transfer it, and a pending check-in request can be completed only by a different user holding `asset_checkout:approve`.
- See "Checkout Request and Approval Webhooks" in `docs/api/api-rate-limiting-and-webhooks.md`.

## 2026-12-13 — Assets report owner, holder and physical location; custody can transfer a client's asset; material adds return link warnings

**Affected endpoints:** `GET /api/v1/assets`, `GET /api/v1/assets/{id}`, `GET /api/v1/assets/export`, `POST /api/v1/assets/{id}/custody`, `POST /api/v1/tickets/{id}/materials`, `POST /api/v1/projects/{id}/materials`, asset-audit routes under `/api/v1/asset-audits`

Asset reads now separate who owns an asset, who is accountable for it, and where it physically is. Receiving equipment and delivering serialized materials reuse an asset that already exists instead of creating a duplicate, and tell the caller when they could not.

**Changes:**

- Asset list and detail responses gain three derived, read-only fields: `owner` (`kind` `client` or `msp`, `client_id`, `name`), `holder` (the open checkout's `kind` — `contact`, `user`, `location`, `asset` or `client` — plus `id`, `name`, `client_id`) and `physical_location` (`source` `custody` with the stock location, bin and `custody_state`, or `source` `asset` with the asset's own location). They are returned whether or not the `asset-checkout` UI flag is on, and follow field-level redaction. A holder asset the caller cannot read appears with `name` and `client_id` set to `null`.
- `GET /api/v1/assets/export` adds `holder_kind`, `holder_name` (display name only) and `checkout_due_date` (ISO) to every CSV and JSON row; they are empty strings for an asset with no open checkout and can be selected with `fields=`.
- `POST /api/v1/assets/{id}/custody` accepts `ticket_id` and `transfer_to_ticket_client`. An MSP-owned asset is accepted whatever its client. A client-owned asset on another client is refused with `400 CLIENT_MISMATCH` carrying `details.assetId` and `details.transferable`; resending with `transfer_to_ticket_client: true` moves the asset to the ticket's client, records the move in asset history and opens custody in one transaction. It needs asset update permission on the asset (`403 PERMISSION_DENIED`, nothing changed, otherwise). `409` now also covers an ambiguous serial or tag match (`asset_identity_conflict`).
- `POST /api/v1/tickets/{id}/materials` and `POST /api/v1/projects/{id}/materials` return an optional `warnings: string[]` on the `201` response when a serialized unit's asset link was refused (another client's asset, ambiguous serial, already linked, or checkout refused or failed). The key is absent when there is nothing to report. A delivered unit that matches an existing asset by serial or tag reuses it and checks it out to the ticket's or project's contact.
- `POST /api/v1/projects/{id}/materials` now runs with the API key's user context, so a REST delivery with no matching asset can create the asset instead of returning a generic warning.
- Asset-audit routes check permissions for act-as requests the same way as the asset routes: both the effective user and the delegating principal must hold `asset:read` (list, get) or `asset:update` (the write routes: create, mark item, complete, cancel). Previously only the effective user was checked.
- See "Owner, Holder, and Physical Location", "Reusing Existing Assets on Receive and Delivery" and "Holders in CSV Import and Export" in `docs/features/asset_management.md`.

## 2026-12-11 — Software licenses REST API with protected product keys

**Affected endpoints (new):** `GET`/`POST /api/v1/licenses`, `GET`/`PATCH`/`PUT`/`DELETE /api/v1/licenses/{id}`, `GET /api/v1/licenses/{id}/product-key`, `GET /api/v1/licenses/{id}/seats`, `POST /api/v1/licenses/{id}/seats/checkout`, `POST /api/v1/licenses/{id}/seats/{checkoutId}/checkin`

Software licenses can now be managed over REST. A license records the product, optional client, manufacturer and vendor, seat count, purchase, expiration and termination data, and whether its seats are reassignable. Seats are handed out to a contact, an MSP user, or an asset as checkouts.

**Changes:**

- New RBAC resource `license` with `create`, `read`, `update` and `delete`. Default grants: `read` for Admin, Dispatcher, Finance, Manager, Project Manager and Technician; `create` and `update` for Admin, Manager and Technician; `delete` for Admin. The co-managed Seat Technician role does not receive it. Existing tenants are reconciled by migration.
- **Product keys are never returned in plaintext by the ordinary endpoints.** List, detail, create and update return masked key metadata only (the last four characters for keys longer than four, fully masked otherwise). The key is stored in the tenant secret store, not in the database row.
- `GET /api/v1/licenses/{id}/product-key` reveals the plaintext key. It requires `license:update` (not just `license:read`) and responds with `Cache-Control: no-store`.
- `GET /api/v1/licenses/{id}/seats` lists seat checkouts, filtered with `status=open|closed|all`. Seat checkout and check-in require `license:update`, and checkout also requires that the caller can read the holder (record-level client scope for contacts, asset read rules for assets).
- Creating or updating a license with a `client_id` is checked against the caller's client scope.
- `requires_acceptance` is accepted on licenses and seat checkouts, but checkouts are currently recorded as not requiring acceptance until the acceptance flow ships.

## 2026-12-11 — Knowledge base articles can be restricted to specific clients

**Affected endpoints:** `GET`/`POST /api/v1/kb-articles`, `GET`/`PUT /api/v1/kb-articles/{id}`

**Changes:**

- New optional fields `client_scope` (`all` | `restricted`, default `all`) and `client_ids` on create and update. `restricted` limits the article to the listed clients in the client portal; a restricted article with no `client_ids` is visible to no client, never to all. On update, `client_ids` replaces the list, and omitting it leaves the list unchanged.
- `restricted` is refused for articles with `audience: public`.
- List rows include `client_scope`; a single-article read also includes `client_ids`. The list accepts a `client_id` filter returning only the articles restricted to that client.
- Internal (MSP) callers are not narrowed by the restriction; it bounds client-portal and co-managed seat readers.

## 2026-12-11 — `PUT /api/v1/assets/{id}/software` replaces an asset's software list

**Affected endpoint (new):** `PUT /api/v1/assets/{id}/software`

**Changes:**

- Send the complete `software` array (at most 5000 items) to replace an asset's installed software. Titles missing from the body are marked uninstalled, never deleted, so their history is kept; an empty array uninstalls everything. A repeated identical request changes nothing.
- Within a title, an omitted field keeps the stored value and an explicit `null` clears it. Items with the same normalized name and publisher collapse into one row, and the last one wins.
- `install_date` accepts only a calendar date (`YYYY-MM-DD`), while `GET` returns it as a timestamp, so shorten the value before sending back what you read.
- Requires `asset:update` on that asset (record-level), not only the coarse permission. Invalid input returns `400` naming the failing field and writes nothing.
- On an asset linked to an RMM, the next RMM sync can overwrite changes made through this endpoint.

## 2026-12-08 — Ticket webhooks carry `ticket_origin` and `source`

**Affected:** outbound ticket webhooks (`ticket.*` events), `payload_fields.ticket`, `event_filter` conditions; workflow action `tickets.find`

Ticket webhook payloads now say how a ticket entered the system, so an integration can tell a portal or email ticket from one an MSP user or an API client opened without fetching the ticket.

**Changes:**

- New ticket payload fields: `ticket_origin` (`internal`, `client_portal`, `inbound_email`, `api` or `recurring`) and `source` (a free-form label recorded by the code path that created the ticket, such as `web_app` or `recurring_ticket`). Both can be `null`.
- Both are selectable in `payload_fields.ticket` and are valid `event_filter` condition fields.
- The workflow `tickets.find` action now returns `source` and `assigned_team_id` for each ticket. In co-managed deliveries `assigned_team_id` is redacted under the same rules as the other assignment fields.
- See "Ticket Origin" in `docs/api/api-rate-limiting-and-webhooks.md`.

## 2026-12-07 — Client billing fields need billing permissions on the REST client endpoints

**Affected endpoints:** `GET /api/v1/clients`, `GET /api/v1/clients/{id}`, `POST /api/v1/clients`, `PUT /api/v1/clients/{id}`, `GET /api/v1/clients/stats`

Before this change, a caller with `client:read`/`client:update` could change billing settings and could infer hidden billing values without any billing permission. Read access and write access to a client's billing fields are now checked separately: `billing:read` to see them, `billing:update` to change them.

The billing fields are `billing_type`, `payment_terms`, `billing_cycle`, `credit_limit`, `credit_balance`, `preferred_payment_method`, `auto_invoice`, `invoice_delivery_method`, `invoice_template_id`, `billing_contact_id` and `billing_email`.

**Changes:**

- `PUT /api/v1/clients/{id}` refuses with `403 FORBIDDEN` when the body contains any persisted billing field and the caller lacks `billing:update`. The check is based on presence, not on whether the value changes: sending the stored value again, or an explicit `null`, still counts as a billing write. Nothing is written when the request is refused.
- The responses of `POST` and `PUT` omit the billing fields when the caller lacks `billing:read`, the same as the read endpoints already did.
- `GET /api/v1/clients` refuses with `403 FORBIDDEN` when a caller without `billing:read` filters by `billing_cycle`, `credit_balance_min`, `credit_balance_max` or `has_credit_limit`, or sorts by a billing field. The request is refused instead of having the filter ignored, so page membership and totals cannot reveal hidden values. Non-billing filters and sorts still work.
- `GET /api/v1/clients/stats` always returns the ordinary counts. Without `billing:read`, the response leaves out `clients_by_billing_cycle`, `total_credit_balance` and `average_credit_balance`, and those aggregates are not computed. The three keys are now optional in the response schema.

## 2026-12-07 — Time entry REST endpoints enforce full read scope and lifecycle rules

**Affected endpoints:** `/api/v1/time-entries` (list, `{id}`, `search`, `stats`, `export`, `approve`, `request-changes`, `bulk`, create, update, delete), `/api/v1/time-sheets/{id}/approve`, `/api/v1/time-sheets/{id}/request-changes`, `/api/v1/time-sheets/bulk`

The REST time-entry surface now uses the same authorization core as the web app. Before this change, some endpoints checked a narrower set of rules or dropped the API key context.

**Changes:**

- **Reads follow the full `time_entry:read` rules.** List, count, get-by-id, search, statistics and export return only entries the caller may read under their authorization bundle rules. These include own and managed entries, assigned work, client-scoped templates, denials for closed bundles, API-key assignments and field projection. Totals in `stats` and rows in `export` are computed over that same scope.
- **Mutations are authorized per entry.** Create, update, delete, bulk changes, `approve` and `request-changes` check the caller's rights on each entry (owner, managed delegation and bundle rules) instead of relying only on the route permission. In `approve` and `request-changes`, an entry the caller may not act on is reported as failed in the per-entry results.
- **Destination work item must be readable.** Creating an entry, or moving one to a different ticket or project task, requires read access to that work item. When saving the entry would also change staffing on the work item, the matching `ticket:update` or project task update permission is required as well.
- **Delete guards.** An invoiced entry is never deleted. An entry on a time sheet can be deleted only while the sheet is `DRAFT` or `CHANGES_REQUESTED`. A standalone entry can be deleted only while the entry itself is in one of those states.
- **API key context.** Requests made with an API key are authorized as that key, including its acting principal, on every time-entry and time-sheet service call.

## 2026-12-07 — Manual invoice currency is resolved, not defaulted to USD; draft billing-profile changes re-resolve terms

**Affected endpoints:** `POST /api/v1/invoices/manual`, `PUT /api/v1/invoices/{id}`

Manual invoices created over REST used to fall back to `USD` when no currency was supplied, and changing a draft's billing profile over REST or in the web app left the old profile's due date, payment method and charge attribution in place.

**Changes:**

- `POST /api/v1/invoices/manual` accepts an optional `currency_code` (3 uppercase letters). The currency is resolved in this order: `currency_code`, then the client's `default_currency_code`, then the tenant's `default_billing_settings.default_currency_code`. The hard-coded `USD` fallback is removed from both the insert and the response. When none of the three is set, the request is refused with `400 VALIDATION_ERROR` and no invoice is created. The web app's manual invoice action uses the same resolver.
- Changing `billing_profile_id` on a draft with `PUT /api/v1/invoices/{id}` re-resolves billing terms from the new profile (`null` clears back to the client default profile): `due_date` and `payment_method` are recalculated unless the same request supplies them explicitly. Charges that follow the header profile are re-pointed to the new profile, except when the same request replaces `items`.

## 2026-12-06 — Dated mid-period quantity true-ups on contract line services

**Affected endpoint:** `PUT /api/v1/contract-lines/{id}/services/{serviceId}`

The endpoint can now record a dated, quantity-only change inside an unbilled service period, using the same proration as the web app: a one-time charge or credit from the effective date through the period end, with the new standing quantity starting at the period end. Integrations such as license-quantity syncs can supply the effective date instead of waiting for the next boundary.

**Changes:**

- New optional request fields: `allow_mid_period`, `mid_period_effective_date`, `effective_period_start`, `expected_version`, `idempotency_key`. Requests without `allow_mid_period: true` behave as before.
- Mid-period requests are quantity-only. `custom_rate`, `type_config`, `rate_tiers` and `user_type_rates` are rejected with `400 VALIDATION_ERROR`.
- New error codes: `422 MID_PERIOD_DATE_NOT_ELIGIBLE`, `422 MID_PERIOD_BOUNDARY_MISMATCH`, `422 TRUE_UP_NOT_ELIGIBLE`, `409 REVISION_EXISTS`, `409 REVISION_VERSION_CONFLICT`, `409 IDEMPOTENCY_KEY_REUSED`. Failed requests leave billing state unchanged.
- A touched draft invoice is recalculated in the same transaction.
- Full request, retry and conflict rules: `docs/api/contract-line-mid-period-true-ups.md`.

## 2026-12-06 — Co-managed Seat Technician role is system-managed

**Affected endpoints:** `/api/v1/roles` and its sub-resources (create, update, delete, bulk, clone, permissions), and user role assignment

The co-managed **Seat Technician** role is now owned by the co-managed seat lifecycle (`roles.managed_by = 'co-managed-seat'`) and can no longer be changed through general role administration.

**Changes:**

- Role responses include a read-only `managed_by` field (`null` for ordinary roles). A managed role is listed only for tenants currently served by its capability.
- Renaming, deleting or changing the permissions of a managed role, assigning it to or removing it from users, and creating or renaming a role into its reserved name are refused with `409` and `code` `MANAGED_ROLE_DEFINITION`, `MANAGED_ROLE_GRANTS`, `MANAGED_ROLE_MEMBERSHIP` or `MANAGED_ROLE_IDENTITY_RESERVED`. In bulk role operations this refusal is returned as-is instead of the generic conflict error.
- A pre-existing hand-made role named "Seat Technician" stays unmanaged and editable. See `docs/security/permissions-system.md` for the ownership model.

## 2026-12-05 — Contract-line billing frequency follows the client's billing cycle

**Affected endpoints:** `PUT /api/v1/contract-lines/{id}`, `POST /api/v1/contract-lines/{id}/copy`, `POST /api/v1/client-contract-lines`, `POST /api/v1/contracts/{contractId}/contract-lines`, `POST /api/v1/contracts`, `POST /api/v1/quotes/{id}/convert`

A line with `cadence_owner: "client"` bills its full rate once per client billing period, and the engine never reads its `billing_frequency`. The API used to accept a `billing_frequency` that differed from the client's cycle and silently ignore it, so a quarterly-labelled line on a monthly client billed every month. Such requests are now refused. Invoice amounts for existing lines do not change, and no stored data is rewritten.

**Changes:**

- **Behavior change:** `PUT /api/v1/contract-lines/{id}` returns `400` `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` when a client-cadence line is given a changed `billing_frequency` that differs from the owning client's billing cycle, or is switched to `cadence_owner: "client"` while a divergent frequency is stored. Send the client's cycle to confirm the rate is per client period, or set `cadence_owner: "contract"` with a supported frequency. The same rule applies to partial update bodies.
- Contract cadence supports only `monthly`, `quarterly`, `semi-annually` and `annually`. Setting `weekly` or `bi-weekly` on a contract-cadence line, or moving a line with one of those frequencies to contract cadence, returns the same `400`.
- A request that repeats the stored values of an existing mismatched line, or changes unrelated fields, still succeeds and leaves `billing_frequency` unchanged.
- `PUT /api/v1/contract-lines/{id}` returns `409` `PROTECTED_CONTRACT_LINE_CADENCE_LOCKED` when it would change `cadence_owner` on a line with billed or claimed history. Keep the owner unchanged and send the client's cycle to confirm the per-period rate, or create a replacement line for future periods.
- Copying a client-cadence line whose frequency differs from the destination client's cycle now needs a decision. `POST /api/v1/contract-lines/{id}/copy`, `POST /api/v1/client-contract-lines`, `POST /api/v1/contracts/{contractId}/contract-lines`, and each `lines` entry of `POST /api/v1/contracts` accept `divergent_frequency_resolution`: `"contract-cadence"` keeps the source frequency on the contract's own schedule, and `"client-period"` charges the source price every client period. Without it, a divergent copy returns `400` `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` before anything is written. A weekly or bi-weekly source accepts only `"client-period"`.
- The `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` error carries `error.details` with `authoredFrequency`, `authoredRate`, `clientBillingCycle`, `contractCadenceSupported`, `choiceRequired` and `resolutions` (`["contract-cadence","client-period"]`, or `["client-period"]` when contract cadence cannot bill the frequency).
- `POST /api/v1/quotes/{id}/convert` keeps each recurring item's quoted frequency. An item whose frequency differs from the client's cycle becomes a contract-cadence line anchored to the contract start. A divergent `weekly` or `bi-weekly` item refuses the whole conversion with `400` `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED`, naming the item in `error.details.quoteItemName`; the quote remains unconverted.
- Generic `POST /api/v1/contract-lines` and bulk create keep their existing request shape. The client-cadence check runs when a line is attached to a client-owned contract.

## 2026-12-04 — Ticket materials carry a billing mode, covering contract and asset ownership

**Affected endpoints:** `GET /api/v1/tickets/{id}/materials`, `POST /api/v1/tickets/{id}/materials`

A ticket material can now be recorded without being invoiced. Each row has a billing mode, and only `billable` rows are ever picked up by invoicing (the billing engine, quick ticket invoices, charge claims and manual invoice links all skip the others). Non-billable and contract-covered rows still consume stock and keep their cost and history.

**Changes:**

- `POST` accepts optional `billing_mode` (`billable` (default), `non_billable`, `contract_covered`), `contract_id` and `asset_ownership` (`client` or `msp`).
- `non_billable` and `contract_covered` rows require `rate` 0; a positive rate is refused with `400` on `rate`. A billable row with `rate` 0 is still invoiced.
- `contract_id` is only accepted with `contract_covered`, and must be an active contract assigned to the ticket's client; otherwise `400` on `contract_id`. A `contract_covered` row may omit the contract. Deleting the contract later clears `contract_id` and keeps the row's billing mode.
- `asset_ownership` applies only to serial-numbered products that create an asset on delivery. It sets who owns the delivered asset; when omitted, the product's default asset ownership is used, and `client` when the product has none.
- Material validation failures (billing combination, insufficient or reserved stock on `quantity`) now return `400` with the field path.
- `GET` and the `POST` response include `billing_mode`, `contract_id`, `contract_name` and `asset_ownership`. `asset_ownership` is read from the delivered asset and is `null` for non-serialized materials or when no asset exists. The asset is created after the write commits, so the `POST` response can show `null` while a later `GET` returns the resolved value.
- Ticket material responses no longer include `catalog_unit_cost` or `catalog_cost_currency`, matching project materials.

## 2026-12-04 — Submit a service request on behalf of a client contact

**New endpoints:** `GET /api/v1/service-requests/catalog`, `POST /api/v1/service-requests/{definitionId}/submissions`

Technicians and integrations can now file a published service request for a client contact, as the MSP-side "Submit on behalf of" flow does in the web app. The contact is the requester, so the catalog and the request's audience rules are evaluated for the contact, not for the caller.

**Changes:**

- `GET /api/v1/service-requests/catalog?clientId=&contactId=` returns the published catalog exactly as that contact would see it in the client portal (`definitionId`, `title`, `description`, `icon`, `categoryId`, `categoryName`, `sortOrder`). Use it to find the `definitionId` to submit.
- `POST /api/v1/service-requests/{definitionId}/submissions` takes `clientId`, `contactId`, `payload` (answers keyed by the form's field keys) and an optional `clientSubmissionKey` (UUID). It returns `201` with `{ submissionId, executionStatus, ticketId }`. Repeating a `clientSubmissionKey` returns the original submission with `200` instead of creating a second one.
- The contact does not need a portal login. When they have an active portal user, that user is recorded as the requester. The API-key user is recorded as the submitter, the created ticket is entered by the API-key user, and its origin is internal (source `msp`) rather than `client_portal`.
- Both endpoints require `client:read` and `contact:read`; submitting also requires `ticket:create`. `service:*` permissions (catalog authoring) are not needed. Client-type users are refused with `403`.
- `404` is returned when the contact does not belong to the client or is outside the caller's read scope, or when the definition is not visible to the contact. Missing required answers return `400`.
- In the chat and MCP registries the `POST` is marked as requiring approval, like `POST /api/v1/tickets`.

## 2026-12-03 — Webhook event filters: conditions, tags and entity types are enforced

**Affected endpoints:** `POST /api/v1/webhooks`, `PUT /api/v1/webhooks/{id}`, and all webhook deliveries

`event_filter.conditions` and `event_filter.tags` used to be accepted and stored but never evaluated, so a webhook configured with them received every event for its subscribed types. They are now enforced at delivery, together with the new `entity_types` part. The full rules are in `docs/api/api-rate-limiting-and-webhooks.md` under "Event Filters".

**Changes:**

- **Behavior change:** existing webhooks that stored `conditions` or `tags` now receive only the events that match them.
- The four parts of `event_filter` (`entity_types`, `entity_ids`, `conditions`, `tags`) are AND-ed. Filters run on the full payload, before `payload_fields` trims it.
- Conditions support `equals`, `not_equals`, `contains`, `not_contains`, `greater_than`, `less_than`, `in` and `not_in`, never coerce types, and fail when the field is absent from the event.
- A filter that could never match is refused with `400` at create and update (unknown entity or condition field, a value type the operator cannot use, or `tags` with nothing taggable subscribed). Changing `event_types` re-runs the check against the stored filter.
- Saving a webhook in Settings → Security → Webhooks keeps the API-only filter parts unchanged.

## 2026-12-01 — Ticket team assignment follows one rule on every write path

**Affected endpoints:** `POST /api/v1/tickets`, `PUT /api/v1/tickets/{id}`

Team assignment used to be applied only by `PUT`/`DELETE /api/v1/tickets/{id}/team`. Other writes changed `assigned_to` and the additional agents directly, so a ticket's team could go stale. The same team rule now runs on REST, the web app, inbound webhook updates, CSV import, bundle propagation, co-managed handoffs, Teams sync and user deactivation.

**Changes:**

- `PUT /api/v1/tickets/{id}` now accepts `assigned_team_id` (uuid or `null`). `POST /api/v1/tickets` already accepted it and now applies the same rule.
- Supplying a team keeps an explicit or existing `assigned_to`. Otherwise the team lead becomes the assignee. Active team members are added as additional agents.
- A team without a lead is refused with `400` ("The selected team does not have a team lead"). An unknown team returns `404`.
- `"assigned_team_id": null` clears the team and keeps the assignee and additional agents.
- **Behavior change:** setting `assigned_to` to `null` without supplying `assigned_team_id` in the same request now also removes the team and all additional agents. Send the team id alongside the cleared assignee to keep the team.
- An explicit `assigned_team_id` on create takes precedence over the board's default-assignee routing.
- A bundled child whose master syncs updates refuses a team-only patch that would fill its locked assignee, the same as a direct `assigned_to` change.
- `TICKET_ASSIGNED` is published from REST and inbound-webhook writes when the write supplies a team, carrying `assignedTeamId`. On REST it suppresses contact and internal notifications, because `TICKET_UPDATED` already notifies the resolved assignee and resources.

## 2026-12-01 — Board kind, per-board ITIL categories and board type switch

**Affected endpoints:** `POST /api/v1/boards`, `PUT /api/v1/boards/{id}`, `POST /api/v1/tickets`, `PUT /api/v1/tickets/{id}`, `POST /api/v1/tickets/from-asset`

Board create, update, delete and type switch now run through the same lifecycle as the settings screen. The board-field rules are described in full in `docs/itil/itil-integration.md`.

**Changes:**

- `category_type` and `priority_type` must be equal (`custom` or `itil`). A create or update that would leave them different is refused with `400`. A board that already holds a mixed pair keeps accepting other edits.
- Changing both kinds on `PUT /api/v1/boards/{id}` is a board type switch. Switching to `itil` seeds the ITIL priorities if missing and the board's own copy of the standard categories. Switching to `custom` requires at least one custom ticket priority. The board's default priority is re-settled for the new kind. No ticket, inbound default, template, schedule or SLA assignment changes.
- Every ITIL board created over REST gets its own copy of the 35 standard categories and, on AlgaPSA tenants, the "ITIL Standard" SLA policy if the tenant has none (assigned unless the board already has a policy). Previously categories were shared tenant-wide and only the first ITIL board worked correctly.
- `display_itil_impact` and `display_itil_urgency` are still accepted on board create and update for compatibility but are no longer persisted.
- Ticket writes check that `category_id` belongs to the ticket's board and `subcategory_id` is its child, and refuse a mismatch with `400`. A standard category id from another ITIL board is translated to this board's copy first. The checks only run when the write changes the priority, category, subcategory or board.

## 2026-11-28 — Invoice finalize and apply-credit derive status from recorded payments

**Affected endpoints:** `POST /api/v1/invoices/{id}/finalize`, `POST /api/v1/invoices/{id}/credit`

Finalizing used to set status `sent` every time, even when the invoice already had payments recorded. Payments stay on an invoice when it is unfinalized, so an invoice that was paid, unfinalized, edited and finalized again lost its payment status.

**Changes:**

- Finalize sets the status from net recorded payments (payments less refunds): `sent` when nothing is paid, `partially_applied` when `total_amount - credit_applied - net_paid` is still above 0, `paid` when that balance is 0 or less. Credit alone never yields `paid`. The finalize engine is shared with the MSP app, so both produce the same status.
- Apply credit no longer overwrites the status written while the credit was applied. It derives the status the same way and computes the balance due from total, credit and net payments. `INVOICE_STATUS_CHANGED` is published only when the derived status differs from the status before the credit was applied, and a prepaid replenishment invoice is settled when the derived status is `paid`.
- `draft`, `cancelled` and `void` are never replaced by a payment status.
- A one-time migration re-derives the status of existing finalized invoices in `sent`, `paid` or `partially_applied` that have recorded payments, so `GET` and list responses for those invoices may show a different `status` after upgrade. Drafts, cancelled and void invoices are not changed.

## 2026-11-27 — `GET /api/v1/assets/stats` reports asset value per currency

**Affected endpoint:** `GET /api/v1/assets/stats`

Asset value used to be one number added up across every asset regardless of currency, and the published schema described it as a sum of a `purchase_price` column that does not exist.

**Changes:**

- New `asset_value_by_currency`: an object keyed by ISO currency code. Each value is the sum of `purchase_cost` for readable assets in that currency. An asset with no `purchase_cost_currency` is counted under the tenant's default currency. Assets with no `purchase_cost` are not counted, and the object is `{}` when no asset has a cost. Amounts in different currencies are never added together.
- `total_asset_value` is now present only when every valued asset uses the same currency, together with new `total_asset_value_currency`. A tenant with no valued assets gets `0` in its default currency. **Inventories with more than one currency no longer receive `total_asset_value`.** Read `asset_value_by_currency` instead.
- All three value fields are omitted (not reported as partial totals) when `purchase_cost` or `purchase_cost_currency` is redacted or closed to the caller for any readable asset.
- The OpenAPI schema now matches what the endpoint returns. The statistics object is `data` itself, with no nested `data` and no `_links`. The schema also documents `deployed_assets`, and `assets_by_client` includes every client.

## 2026-11-27 — `GET /api/v1/software/search` works with API keys

**Affected endpoint:** `GET /api/v1/software/search`

Calls authenticated with `x-api-key` always failed with `500`, because the route did not pass the key's identity to the search action. Session callers were not affected.

**Changes:**

- API-key callers now get `200` with the paginated results. The search runs as the key's user, requires `asset:read`, and applies record-level read authorization.
- Missing or invalid credentials return `401`, and a co-managed workspace still awaiting acceptance returns `409` (`CO_MANAGED_NOT_ACTIVE`). Both use the standard `{ "error": { "code", "message" } }` body. A caller without `asset:read` gets `403`, and invalid parameters get `400`, with the route's existing `{ "error": "<message>" }` body. Other failures are still `500`.
- `limit` is documented as 1–100, matching what the route already enforced (the schema said 200). `limit=101` or more returns `400`.

## 2026-11-24 — Portal invitations: resend by invitation state, configurable validity

**Affected endpoints:** `POST /api/v1/clients/{id}/portal-invitations`, `POST /api/v1/portal-invitations/bulk`

Invitations used to live for a fixed 24 hours, which made a rollout a manual chase. The validity is now a tenant setting (default 7 days, clamped to 1–30) and a batch can be aimed at the contacts whose invitation lapsed instead of listing their ids.

**Changes:**

- New optional `invitation_states`: an array of `expired` and/or `pending`, selecting the contacts of the client whose *latest* invitation is in one of those states. One of `contact_ids`, `all_eligible: true` or `invitation_states` is still required. Combined with `contact_ids` it narrows that list; combined with `all_eligible` it wins, because it is the narrower chase-up set.
- Resending to a contact that already holds an unused, unexpired invitation now extends that invitation to the full validity and keeps the same token, so the link in the earlier email stays usable and matches the expiry the new email states. A resend to a different primary mailbox revokes and replaces the token, even if the previous address remains additional, preserving delivery provenance when that address is later removed.
- Invitation lifetime comes from the tenant's client portal settings (default 7 days). The setting itself is not exposed over REST — client portal settings have no API surface — so it is read and written in the MSP app only.
- New per-contact `error_code` values in `results`: `CONTACT_INACTIVE` (the contact is deactivated, so a link mailed to it could never be used), `INVITATION_STATE_MISMATCH` (an explicitly listed contact is no longer in the state the batch was aimed at) and `RATE_LIMITED` (previously reported as `INVITATION_FAILED`). A deactivated contact that used to come back `sent` now comes back `skipped` with `CONTACT_INACTIVE`.
- Only the latest invitation may be renewed or verified. A newer used or revoked row cannot expose an older usable token; superseded links show as revoked in history. Concurrent sends serialize on the contact.
- A token is also refused at use time when the contact was deactivated or when the address the invitation was sent to is none of the contact's addresses any more — its primary one or any of its additional ones, the same set that decides whose address an incoming email is. A link sitting in an address the MSP kept on the contact therefore still works; resending repairs the rest. Lapsed invitations are now retained for 90 days instead of being deleted on the next completed setup, so they stay visible as expired.
- `POST /api/v1/portal-invitations/bulk` also accepts optional `invitation_states` alongside required `contact_ids`, with the same validation, narrowing and per-contact mismatch result.

## 2026-11-21 — Inbound webhook management works with API keys; authentication failures return `401`

**Affected endpoints:** every `/api/v1/inbound-webhooks` route (list, create, get, update, delete, `test`, `capture-sample`, `rotate-secret`, `actions`, `deliveries`, delivery detail and `replay`), and any `/api/v1` route whose handler raises an authentication error

The inbound webhook management routes only recognized a signed-in browser session. A caller that authenticated with an API key reached the handler without an identity and got `500`, so integrations could not create, inspect or replay inbound webhooks over REST.

**Changes:**

- All inbound webhook management routes now accept an API key (`x-api-key`) as well as a browser session. The key's user must hold the matching `inbound_webhook` permission (`read`, `create`, `update`, `delete` or `replay`); a key without it gets `403`. No new permissions were added, and request and response shapes are unchanged.
- An authentication failure on a `/api/v1` route now returns `401` with `{"error": {"code": "UNAUTHORIZED", "message": "..."}}` instead of falling through to `500 INTERNAL_ERROR`. Errors that already carried their own status code keep it.
- The receiver endpoint `POST /api/inbound/{tenantSlug}/{webhookSlug}` is not affected; it still authenticates each delivery with the webhook's own `auth_type`.

## 2026-11-21 — Bulk invoice cancel requires `invoice:void`; permissions rechecked for each invoice

**Affected endpoint:** `POST /api/v1/financial/bulk/invoices`

This tightens the permission model described in the 2026-11-09 entry below. Each bulk operation now needs the same lifecycle permission as the matching single-invoice action, and a permission removed while a batch is running stops the remaining invoices from being processed.

**Changes:**

- The route requires `financial:update`. The service also requires `invoice:update` plus the permission for the chosen operation: `invoice:finalize` for `finalize` and `invoice:void` for `cancel`. Holding only `invoice:update` or `financial:update` is no longer enough for either operation, and the request returns `403` before any invoice is touched.
- The operation's permission is checked once before the batch starts and again before each invoice. If the caller loses it partway through, each remaining invoice is reported in `results` with `success: false` and a permission error; invoices already processed stay finalized or voided.
- `cancel` still requires `accounting_integrations:remote_mutate`, checked per invoice, when an accounting integration is connected.
- API-key callers are recorded as the actor on the void, so cancellation ledger metadata names the API key's user.

## 2026-11-21 — Board team default, Admin team creation and category trees

**Affected endpoints:** `PUT /api/v1/boards/{id}`, `GET /api/v1/boards/{id}`, `POST /api/v1/teams`, `GET /api/v1/categories/ticket/tree`, `GET /api/v1/categories/ticket/tree/{boardId}`, and the role, permission, team and metadata routes

Three REST calls failed for administrator API keys even though the same actions worked in the app.

**Changes:**

- Board update accepts `default_assigned_team_id` (a team id, or `null` to clear it), and board responses return it. The update schema did not accept the field before.
- An API key belonging to an Admin can now create teams. The REST permissions behind the team, role, permission and metadata routes (`team:create`, `role:*`, `permission:*`, `metadata:read`) are now in the permission catalog, and a migration adds them to every tenant's Admin role. Existing custom role grants are left as they are. Keys whose user lacks the permission still get `403`.
- Both category tree routes return `200` with the category hierarchy. The unscoped route returns the tenant's ticket categories, and the `{boardId}` route returns only that board's categories. Both used to fail with `500`.
- If a request hits a database column the server expects but does not have, the response is `500` with `error.code` `INTERNAL_CONFIGURATION` and a fixed message instead of `INTERNAL_ERROR`. Outside production, `error.details` names the table and column.

## 2026-11-20 — Attaching a non-template contract line returns `400`, not `500`

**Affected endpoints:** `POST /api/v1/contracts/{contractId}/contract-lines`, and contract creation that passes lines in the same call

The attach endpoint copies a line that belongs to a contract template onto the contract; it does not move an existing line. Passing the id of an ordinary (non-template) contract line used to fail with an opaque `500`.

**Changes:**

- An existing contract line that is not a contract-template line returns `400 VALIDATION_ERROR`, with a message naming the line id.
- An id that does not exist at all still returns `404`.
- The same translation applies when lines are supplied while creating a contract.

## 2026-11-20 — `POST /api/v1/users/bulk/create` and `PUT /api/v1/users/bulk/deactivate` work as documented

**Affected endpoints:** `POST /api/v1/users/bulk/create`, `PUT /api/v1/users/bulk/deactivate`

Both routes were wired to the single-user handlers. Bulk create validated against the single-user schema, so it created at most one user, and bulk deactivate failed on the literal path segment `bulk`, so it could not be used. Both now have their own handlers and request schemas.

**Changes:**

- Bulk create takes `users` (1–100 single-user create bodies) and optional `options`. A single-user body is rejected with `400`. Omitting `options` gives the same defaults as sending `{}`: `skip_invalid: true`, `send_welcome_email: true`, `force_password_reset: false`, `dry_run: false`.
- The batch runs in one transaction with a savepoint per user. With `skip_invalid: true` a rejected user rolls back only its own rows and is listed in `errors` by `index`; with `skip_invalid: false` the whole batch rolls back. Users created earlier in a batch are visible to later ones.
- `dry_run: true` validates every entry and returns the summary without opening a transaction.
- `force_password_reset` now sets the account's must-change-password preference. `send_welcome_email` now sends each new account a password-setup link after the batch commits, so a mail failure never undoes an account.
- A duplicate email that stops the batch returns `409` (as single-user create does) instead of `500`. A seat-limit refusal still returns `403 LICENSE_LIMIT_REACHED`. Success returns `201` with `total_processed`, `successful`, `failed`, `errors` and `results`.
- New users can no longer be given a role from the other portal, for example an MSP role on a client-portal user. This applies to single and bulk create.
- Bulk deactivate takes `user_ids` (1–100) and `deactivate` (default `true`; `false` reactivates). Reactivating internal users is checked against the seat limit, and an over-limit request fails as a whole.

## 2026-11-19 — Bulk client portal invitations

**New endpoints:** `POST /api/v1/clients/{id}/portal-invitations`, `POST /api/v1/portal-invitations/bulk`

Integrations could only invite one contact at a time. Both endpoints send invitations one by one, so a bad address or a contact the caller may not invite never blocks the rest of the batch.

**Changes:**

- `POST /clients/{id}/portal-invitations` takes `contact_ids` (1–500) or `all_eligible: true` (every active contact of the client with no portal user yet). One is required; `all_eligible` is ignored when `contact_ids` is given. Ids that do not belong to the client in the path are skipped.
- `POST /portal-invitations/bulk` takes `contact_ids` (1–500) across any clients; each contact is authorized against its own client.
- Both require `user:invite`. Explicit ids are checked against the caller's client scope the same way as "all eligible", and a contact outside that scope is reported as not found.
- The response is always `200` with `total`, `sent`, `skipped`, `failed` and a per-contact `results` array (`contact_id`, `email`, `status` of `sent`/`skipped`/`failed`, `invitation_id`, `error_code`, `message`). Skips cover missing or invalid email, an existing portal user, a shared mailbox, or a contact outside the client.
- `400` for an empty target set (`NO_TARGETS_SELECTED`), more than 500 contacts (`BATCH_LIMIT_EXCEEDED`), an invalid payload, or a tenant not configured to send invitations. `403` when the caller lacks `user:invite`.
- Both routes are marked `x-chat-approval-required`, so the AI assistant and MCP clients must get approval before calling them.

## 2026-11-19 — `DELETE /api/v1/contacts/{id}` checks dependencies

**Affected endpoint:** `DELETE /api/v1/contacts/{id}`

The REST delete removed the contact row without the dependency check or the cleanup that the MSP app runs. A contact with a portal user could be deleted, leaving an account that could neither sign in nor be invited again.

**Changes:**

- A contact with dependent records (portal user, tickets, interactions, documents, survey records, asset links and similar) is no longer deleted. The call returns `409 CONFLICT` with `details.code`, `details.dependencies` and `details.alternatives`.
- A successful delete now runs the same cascade as the MSP app: phone numbers, additional email addresses, comments, portal invitations, asset and group links, RMM mapping, notes document and Entra reconciliation entries.
- Portal accounts already orphaned this way are recovered rather than blocked: inviting or creating a portal user for a contact with the same email relinks the existing account to that contact.

## 2026-11-18 — `POST /api/v1/tickets` applies board default user and team

**Affected endpoint:** `POST /api/v1/tickets`

Tickets created over REST used to ignore the board's default assignment and arrived unassigned, while the same board routed Quick Add and inbound-email tickets to its default user or team. Board-default routing now runs once in the shared ticket-creation path, so REST, Quick Add, and inbound email resolve assignment the same way.

**Changes:**

- New optional body field `assigned_team_id` (uuid or `null`). `assigned_to` now also accepts `null`.
- An **omitted** field is filled from the board: omitted `assigned_to` takes the board's default user; the board's default team is applied only when **both** `assigned_to` and `assigned_team_id` are omitted. Applying the default team uses the normal team-assignment semantics: the team lead becomes the primary assignee when none was resolved, and team members are added as additional agents.
- An **explicit** value always wins. A user id or team id is stored as sent. An explicit `null` keeps that field empty, and an explicit `assigned_to` (including `null`) also suppresses the board's default team, so a team lead never replaces the requested assignee.
- Sending only `assigned_team_id` still lets the board's default user fill the omitted `assigned_to`.
- Stale defaults soft-fail: a default user who is no longer a valid assignee, or a default team that no longer exists or has no lead, is skipped and the ticket is still created (`201`).
- Assignment events published after creation carry the persisted assignee.

**Migration note:** Integrations that relied on REST-created tickets landing unassigned on a board with a default assignment must now send `"assigned_to": null` (and, if needed, `"assigned_team_id": null`).

## 2026-11-15 — Client billing profiles over REST (read-only)

**New endpoints:** `GET /api/v1/clients/{id}/billing-profiles`, `GET /api/v1/clients/{id}/billing-profiles/{profileId}`

Before this, an integration could manage a billing profile's contacts but could not list a client's billing profiles or read their settings. You can now read them, which is also how you discover `billing_profile_id` values. Nothing can be created, updated or deleted through these endpoints, and the client detail response is unchanged.

**Changes:**

- Both endpoints require `client:read`, not a separate billing-profile permission.
- The list includes inactive profiles. The default profile comes first, then the rest by name, then by `billing_profile_id`.
- A profile that belongs to another client returns `404`, never `403`.
- Each profile carries its invoicing settings: bill-to name and location, billing contact and email, tax exemption and certificate, tax ID, PO number and whether a PO is required, invoice delivery method and template, billing cycle, payment terms, preferred payment method, plus `is_default`, `is_system_managed_default`, `is_active` and `bills_separately`. A `null` setting means the profile inherits it from the client; it is returned as stored, not resolved.
- `bill_to_location_name`, `billing_contact_name` and `invoice_template_name` are display names for the matching IDs. Each is `null` when its ID is unset, and `invoice_template_name` is also `null` when the referenced template has since been deleted.

## 2026-11-15 — Admin API keys can call `/meta`, `/roles` and `/webhooks`; webhook calls are tenant-scoped

**Affected endpoints:** `/api/v1/meta/*`, `/api/v1/roles*`, `/api/v1/webhooks*`

These routes checked the permissions `metadata`, `role` and `webhook`, but those permissions did not exist, so every caller got `403`, including an MSP Admin API key. They now exist and are granted by default to the MSP Admin role only. Admin keys get `200`; other roles still get `403` unless you add the permission to them.

**Changes:**

- New permissions: `metadata:read`; `role:read|create|update|delete`; and `webhook:read|create|update|delete|test|trigger|retry|verify|analytics|export|bulk_update|manage_security|manage_subscriptions|system_settings`. A migration adds them to every existing tenant's Admin role. Technician and Manager gain nothing.
- `metadata:read` also exists on co-managed seats, since `/api/v1/meta` is reachable there. The roles and webhooks routes are not available on co-managed seats.
- Every webhook operation is now scoped to the caller's tenant. A webhook ID from another tenant returns `404`. Deleting a webhook removes its deliveries and its signing secret. Before this change, delete did not filter by tenant.
- `GET /webhooks/{id}/deliveries` returns `404` for an unknown webhook. Test sends are recorded as deliveries with `is_test`.
- `PUT /webhooks/{id}` persists only fields that have a column. Event types are stored on the webhook's `event_types`.
- Webhook templates are not implemented. `GET /webhooks/templates` returns `200` with an empty list, and `GET /webhooks/templates/{id}` returns `404`. `POST /webhooks/templates`, `PUT` and `DELETE /webhooks/templates/{id}`, and `POST /webhooks/templates/{id}/create` return `501 NOT_IMPLEMENTED`.
- Still `403` for every caller, including Admin: `/api/v1/rbac/permissions`, and endpoints that check the `category`, `country` or `search` permissions. These permissions are not declared yet.

## 2026-11-14 — Recurring ticket definitions over REST (and MCP)

**New endpoints:** `GET|POST /api/v1/tickets/recurring`, `POST /api/v1/tickets/recurring/preview`, `GET|PUT|DELETE /api/v1/tickets/recurring/{definitionId}`, `POST /api/v1/tickets/recurring/{definitionId}/pause`, `POST /api/v1/tickets/recurring/{definitionId}/resume`, `GET /api/v1/tickets/recurring/{definitionId}/upcoming`, `GET /api/v1/tickets/recurring/{definitionId}/occurrences`, `POST /api/v1/tickets/recurring/{definitionId}/clients`, `PUT|DELETE /api/v1/tickets/recurring/{definitionId}/clients/{clientId}`, `POST /api/v1/tickets/recurring/{definitionId}/clients/{clientId}/pause|resume`

Recurring ticket schedules ("definitions") were UI-only. They can now be created, maintained and monitored over REST, and the same 15 operations are registered for the MCP integration, so an automation can set up "renew the APNs certificate every year for these clients" without opening the UI. A definition pairs a ticket template (which supplies the ticket content) with a recurrence rule, timing and a list of clients; one ticket is generated per client per occurrence.

**Changes:**

- `POST /tickets/recurring` creates a definition; `PUT /tickets/recurring/{definitionId}` is a **full replace** (omitted fields return to their defaults). The body is the same contract the UI uses: `name`, `ticket_template_id`, `overrides`, `status_id`, `assigned_to`, `assigned_team_id`, `additional_agent_ids`, `recurrence`, `start_date`, `create_time`, `due_time`, `lead_days`, `non_business_day_policy`, `open_previous_policy`, `notify_client_on_create` and `is_active`.
- `DELETE /tickets/recurring/{definitionId}` **archives** the definition (`204`); there is no unarchive. Writes to an archived definition return `409`.
- `GET /tickets/recurring` lists definitions, filtered by `status` (`active`, `paused`, `archived`, `all`; default `all`) and `search` (name substring), with `page`/`limit` paging.
- `POST /tickets/recurring/{definitionId}/pause` and `/resume` stop and restart generation for the whole schedule; the per-client variants under `/clients/{clientId}/pause|resume` do the same for one client.
- `GET /tickets/recurring/{definitionId}/upcoming` returns the next five due dates plus `definition_status`, so callers can tell that a paused schedule's dates will not actually fire. `POST /tickets/recurring/preview` computes dates for an unsaved draft. Both return five dates, even for a yearly rule, unless the rule ends sooner.
- `GET /tickets/recurring/{definitionId}/occurrences` is the run history: one row per generation attempt, filtered by `status` (`created`, `skipped`, `missed`, `failed`) and `client_id`. An unknown definition returns `404` rather than an empty page.
- Clients: `POST .../clients` adds clients with a `{ "client_ids": [...] }` body (up to 100); `PUT .../clients/{clientId}` sets that client's `overrides`, `contact_id`, `location_id` and `asset_ids`; `DELETE .../clients/{clientId}` removes the client from the schedule but keeps its occurrence history. `{clientId}` is the client's `client_id`; a client that is not on this definition returns `404`, while an unknown client named in the add-clients body returns `400`.
- Permissions: the `recurring_ticket` resource (`read`, `create`, `update`, `delete`; client management uses `update`). Because a definition decides the board, status and assignment of tickets it will create, any write that sets those fields or adds clients is also authorized as `ticket:create` for each affected client before anything is written; a refusal is `403`.

## 2026-11-14 — Documentation links on ticket templates

**Affected endpoints:** `POST /api/v1/tickets/templates`, `GET|PUT /api/v1/tickets/templates/{templateId}`, `POST /api/v1/tickets/templates/{templateId}/instantiate`

Ticket templates can now carry documentation links (for example Hudu articles or runbooks in another system), and every ticket created from the template gets a copy of those links. This applies to tickets from `instantiate`, from recurring schedules, and from the UI.

**Changes:**

- Template bodies accept an optional `links` array (up to 50). Each entry has `system` (a built-in key such as `hudu`, or a custom system key), `external_id`, and optional `realm`, `url` (http/https), `title` and `metadata`. There is no `relationship` field: template links are always copied onto tickets as **reference** links, hidden from the client portal by default. `PUT` replaces the stored list.
- Duplicate links (same `system` and `external_id`) in one template are rejected with `400`.
- Copied links appear in `GET /tickets/{id}/external-links` like any other reference link, and emit `TICKET_EXTERNAL_LINK_ADDED`. Editing the template later does not change links already copied onto existing tickets.
- `hudu` is a new built-in external system. It has no URL template, because each tenant runs its own Hudu host, so a `url` must be supplied.
- Reference links are now unique per ticket rather than per tenant: several tickets (for example every ticket from one recurring schedule) can cite the same external record. Origin and mirror links remain unique per external record across the tenant.

## 2026-11-14 — Row-level denials return 404 and redacted fields are omitted

**Affected endpoints:** project, ticket, quote and asset reads under `/api/v1/projects`, `/api/v1/tickets`, `/api/v1/quotes` and `/api/v1/assets`, including their sub-resources (ticket documents, comments, materials and agents; asset custody, notes, software, RMM data and summary; project links; inventory lookup), list, search, export and stats endpoints, and the records returned by writes.

Previously these endpoints checked whether a record could be read but then returned it whole, ignoring field-level redaction decided by the caller's authorization policy. Responses are now projected through the same authorization decision the UI uses.

**Changes:**

- A single-record read that the caller's policy denies or suppresses for that specific record now returns **`404 Not Found`**, so the response no longer confirms that the record exists. A caller that lacks the RBAC permission altogether still gets `403`. Integrations that treated `403` as "exists but hidden" should handle `404` instead.
- Fields hidden by the policy are left out of the record. Display values derived from a hidden field (for example a name resolved from a hidden ID) are returned as `null`, and nested records are projected with their own rules.
- Lists, search, export and stats apply the projection to each row before paging and aggregation: suppressed rows are not returned and not counted in totals, filters and searches on a hidden field match nothing, and stats omit aggregates computed from hidden fields.

## 2026-11-13 — Role floors: every user keeps a role, every tenant keeps an MSP Admin

**Affected endpoints:** `POST /api/v1/users`, `PUT /api/v1/users/{id}` (deactivation), `DELETE /api/v1/users/{id}`, and `POST|PUT|DELETE /api/v1/users/{id}/roles`

A tenant could previously lock itself out by removing roles, deactivating or deleting users until no active MSP Admin was left, or leave a user with zero roles. Two invariants are now enforced on every write path (UI server actions, the shared user and role services, the `User` model and the REST API), checked inside the caller's transaction under a per-tenant advisory lock so concurrent requests cannot race past them:

- **Every interactive user keeps at least one role.** A change that would leave an internal or client user with no roles is refused with `400` (`A user must keep at least one role. …`). This includes a role replacement with an empty `role_ids`.
- **The tenant keeps at least one active internal user with the built-in MSP Admin role.** Removing that role from, deactivating, or deleting the last such user is refused with `409` (`A tenant must keep at least one active MSP Admin user.`). Bulk deactivation counts the other users in the same request as already gone, so deactivating every admin at once is also refused.

**Changes:**

- `role_ids` is now **required** on `POST /api/v1/users` and must contain at least one role id; omitting it or sending `[]` returns `400`. Integrations that created a user and assigned roles in a second call must send the roles on create.
- To change a user's only role, assign the new role first and then remove the old one, or replace the set in one `PUT /users/{id}/roles` call with a non-empty `role_ids`.
- To hand MSP Admin to someone else, grant it to the new admin before removing it from, deactivating, or deleting the old one.

## 2026-11-09 — Inbound webhook receiver: `429 evaluator_busy` and mapping limits

**Affected endpoint:** `POST /api/inbound/{tenantSlug}/{webhookSlug}`

The workflow expression engine evaluates inbound webhook idempotency expressions and field mappings. It now has hard resource limits and a shared admission queue, so a flood of requests or one runaway expression can no longer exhaust the server. Senders can see two new receiver responses.

**Changes:**

- **`429` with `Retry-After`.** When every expression slot is busy and the request cannot get one in time, the receiver returns `429` with body `{"error": "evaluator_busy"}`, plus `delivery_id` once the delivery has been recorded. This error is retryable. Senders should wait the number of seconds in `Retry-After` and resend the same payload. A `429` delivery is recorded as failed, so the duplicate check does not block the retry, even when it carries the same idempotency key.
- **Per-delivery mapping budget.** All expression work for one delivery, including idempotency-key extraction and every field mapping, is capped at about 3 seconds of CPU time and 15 seconds of elapsed time. Each single evaluation is also capped (250 ms CPU, 2 s elapsed). A delivery that exceeds a cap returns `400` with `{"error": "mapping_failed"}` and is recorded as a failed delivery. Retrying it does not help; simplify the mapping instead.
- **Expression size limits.** Workflow and mapping expressions are now limited to 8 KB of source, 1,024 syntax nodes, nesting depth 64, 4,096 evaluation steps, 4,096 items for range expressions, 4 MB of intermediate data and 256 KB of output. Expressions over these limits are rejected when a workflow is validated or published. At runtime they fail like any other expression error. The old configurable wall-clock timeout for expressions was removed.

Self-hosted operators can tune the shared admission queue with `WORKFLOW_EVAL_MAX_CONCURRENCY` (default 6, range 1–64) and `WORKFLOW_EVAL_QUEUE_TIMEOUT_MS` (default 2000).

## 2026-11-09 — Quote status can no longer be set with PUT; new cancel command

**Affected endpoints:** `PUT /api/v1/quotes/{id}`, new `POST /api/v1/quotes/{id}/cancel`

`PUT /api/v1/quotes/{id}` used to accept a `status` field. A caller with only `billing:update` could therefore move a quote from `pending_approval` to `approved` or `sent` and skip the `/approve` route, which requires `quotes:approve` and applies the self-approval policy. Quote status is now changed only through the named lifecycle commands, each with its own permission check and activity row.

**Changes:**

- `PUT /quotes/{id}` no longer accepts `status`, and the request body is now strict. A body that contains `status`, or any other unknown field, returns `400 VALIDATION_ERROR` (`unrecognized_keys`) and nothing is written, including the other fields in the same request. This applies to every role. Editable fields such as `title` or `po_number` behave as before.
- To change status, use the command for that transition: `/submit-for-approval`, `/approve`, `/send`, or the new `/cancel`.
- `POST /quotes/{id}/cancel` cancels a quote. It takes an optional `reason` (up to 2000 characters) and requires `billing:update`. A quote can be cancelled from `draft`, `pending_approval`, `approved`, `sent`, `accepted`, `rejected` or `expired`. Cancelling an already-cancelled quote returns `200` and changes nothing. Cancelling a `converted`, `superseded` or `archived` quote returns `409`. A successful cancel records `status_changed` and `cancelled` entries in `GET /quotes/{id}/activities`.

**Migration note:** If an integration cancels quotes with `PUT {"status": "cancelled"}`, switch it to `POST /quotes/{id}/cancel`. Any integration that sends `status` on `PUT` now gets `400`.

## 2026-11-09 — Bulk invoice operations limited to finalize and cancel

**Affected endpoint:** `POST /api/v1/financial/bulk/invoices`

The bulk invoice endpoint now runs each invoice through the same service operation and permission checks as the single-invoice endpoints. Before this change, the bulk path wrote invoice status directly and bypassed those checks.

**Changes:**

- `operation` accepts only `finalize` and `cancel`. Any other value returns `400` before an invoice is processed.
  - `finalize` runs the normal finalize operation and requires `invoice:finalize`.
  - `cancel` voids each invoice through the normal void operation. When an accounting integration is connected, the void also requires `accounting_integrations:remote_mutate`.
- The caller also needs `invoice:update`. `invoice:update` and the operation's permission are checked once, before any invoice in the batch is processed; `accounting_integrations:remote_mutate` is checked per invoice when it is voided.
- `send` was removed. Requests with `operation: "send"`, including those that pass `email_addresses`, now fail validation. Bulk invoice email will return once it uses the same recipient delivery as single invoices. Until then, send invoices one at a time.
- `apply_credit` is still unsupported, because the earlier bulk command reported success without applying credit. Apply credit per invoice with `POST /api/v1/invoices/{id}/credit`.
- `invoice_ids` must contain 1 to 50 IDs. Each invoice is processed independently. Each entry in `results` reports `success` and `error`, plus an `outcome` of `finalized` or `voided` when the operation succeeds.

## 2026-11-09 — Time-sheet status changes through PUT follow the approval rules

**Affected endpoint:** `PUT /api/v1/time-sheets/{id}`

`PUT /time-sheets/{id}` used to write `approval_status` like an ordinary field, so a technician could approve their own time sheet through the API. `approval_status` is now derived state. When a `PUT` carries a different `approval_status`, the change goes through the same transition rules as `/submit`, `/approve` and `/request-changes`, in the same transaction as the other fields.

**Changes:**

- `SUBMITTED` is allowed from `DRAFT` or `CHANGES_REQUESTED`, only by the sheet's owner, and only when the sheet has at least one time entry.
- `APPROVED` is allowed from `SUBMITTED` and requires `time_sheet:approve`. It sets `approved_at` and `approved_by` and approves the sheet's entries.
- `CHANGES_REQUESTED` is allowed from `SUBMITTED` and requires a non-blank `change_reason`. Without one, the request returns `400` before anything is written.
- Any other target status returns `409`. A refused transition returns `403`, `400` or `409` and rolls back every field in the request, not just the status.
- Acting on another user's time sheet requires `time_sheet:manage`, and so does any change to an `APPROVED` sheet. `time_sheet:update` covers only the caller's own sheets. Holding `time_sheet:approve` alone does not allow a status change through `PUT` on someone else's sheet; use `/approve` or `/request-changes` instead.

## 2026-11-08 — Time-sheet write endpoints fixed; submission and approval notes become a history

**Affected endpoints:** `POST /api/v1/time-sheets`, `PUT /api/v1/time-sheets/{id}`, `POST /api/v1/time-sheets/{id}/submit`, `/approve`, `/request-changes`, `/reverse-approval`, `GET /api/v1/time-sheets/{id}`, `/search`, `/export`

The time-sheet submit, approve, request-changes and reverse-approval endpoints wrote `submission_notes` and `approval_notes` columns that do not exist on `time_sheets`, so those steps failed over REST with `500`. (`POST` and `PUT` were already fixed on 2026-10-27.) All of them now persist correctly. Notes written along the way are kept as a per-sheet history instead of a single overwritten field.

**Changes:**

- **Notes history.** `submission_notes` on `/submit`, `approval_notes` on `/approve`, `change_reason` and `detailed_feedback` on `/request-changes`, and `reversal_reason` on `/reverse-approval` are each stored as a separate history entry. `GET /time-sheets/{id}` returns them as a `notes` array. Each entry has `note_id`, `kind` (`submission`, `approval`, `request_changes`, `reverse_approval` or `legacy`), `note`, `detail`, `created_by`, `user_name` and `created_at`. Approval notes, change requests and reversals are also posted as approver comments.
- **Removed fields.** `notes` sent on `POST` or `PUT /time-sheets` is ignored and is no longer returned on a time sheet; `created_at` and `updated_at` are no longer returned either, because the table has no such columns. Existing `time_sheets.notes` values are migrated into the history as `kind: "legacy"`.
- **Guarded status changes.** `/submit` and `PUT` with `approval_status` follow the same lifecycle rules as the UI; see the 2026-11-09 entry for the details.
- **Search** now matches the `query` against the owner name and note history text (`fields=user_name,note`).
- **Export** returns every matching time sheet instead of stopping at 25 rows. Its array filters (`approval_statuses`, `user_ids`, `period_ids`, `fields`) accept repeated keys or comma-separated values, like search.

**Migration note:** Stop sending `notes` on create or update; send `submission_notes` on submit instead. Read the latest reviewer feedback from the `notes` history on `GET /time-sheets/{id}`.

## 2026-11-08 — Ticket API: historical `entered_at` and comment `created_at` for imports

**Affected endpoints:** `POST /api/v1/tickets`, `PUT /api/v1/tickets/{id}`, `PUT /api/v1/tickets/{id}/status`, `POST /api/v1/tickets/{id}/comments`

Migrating ticket history from another PSA used to stamp every imported ticket and comment with the time of the import, and fire the same SLA timers, notifications, webhooks and workflows as live work. The ticket API now accepts the original timestamps and records the data silently as history.

**Changes:**

- `POST /tickets` accepts `entered_at`, an ISO 8601 datetime with an explicit offset (`Z` or `+hh:mm`; date-only values are rejected) that is not in the future. Supplying it marks the ticket as a **historical import**: it is stored with that open date and `source=api_import`, no SLA clock starts, and `TICKET_CREATED` is not published, so no notifications, webhooks or workflows run.
- A historical ticket can be imported already closed with `closed_at` and optional `closed_by` (defaults to the API user). Both require `entered_at`. `closed_at` is required for a closed status, rejected for an open one, and must satisfy `entered_at <= closed_at <= now`. The ticket is stored closed without firing `TICKET_CLOSED`.
- `POST /tickets/{id}/comments` accepts a historical `created_at` (same format rules, not before the ticket's `entered_at`, and for a reply not before its parent comment). The comment keeps that timestamp and publishes nothing: no `TICKET_COMMENT_ADDED`, notifications, webhooks, workflows, SLA first response or response-state change. It cannot be combined with `scheduled_publish_at`, `scheduled_publish_tz`, `cc` or `bcc` (`400`).
- `PUT /tickets/{id}` accepts `entered_at` to correct an existing ticket's open date. The value must not be in the future or later than the ticket's closure or earliest comment. A correction that changes only `entered_at` does not publish `TICKET_UPDATED` or change SLA state; the original creation audit timestamp is kept.
- `closed_at` on `PUT /tickets/{id}/status` is honored when that status change closes the ticket and must not be in the future or before `entered_at`. Unlike a historical create, this still fires `TICKET_CLOSED`; use the notification suppression flags to silence it.
- Historical writes require an internal MSP user with `ticket:create` (tickets) or `ticket:update` (comments and corrections). Client-portal callers get `403`.
- The ticket CSV import uses the same path, so imported tickets get their historical dates at insert time rather than being rewritten afterwards.

## 2026-11-08 — Ticket priority must match the board's priority type

**Affected endpoints:** `POST /api/v1/tickets`, `PUT /api/v1/tickets/{id}`, `POST /api/v1/tickets/from-asset`

Each board uses either ITIL priorities or custom priorities (its `priority_type`). The API previously accepted any priority on any board, so integrations could create tickets whose priority the board's UI could not display or edit. Ticket writes now validate the priority against the effective board.

**Changes:**

- Creating a ticket with an ITIL priority on a custom-priority board, or a custom priority on an ITIL board, returns `400 VALIDATION_ERROR` on `priority_id`. The message names both, in the form "Priority ‘<priority>’ is an ITIL priority but board ‘<board>’ uses custom priorities" (or the reverse).
- On update, the check runs whenever `board_id` or `priority_id` changes, including an explicit `null`. Moving a ticket to a board of the other type while it keeps an incompatible priority is refused, so send a compatible `priority_id` in the same request. An update that changes neither field, or re-sends the stored values, still succeeds on an older ticket whose pair already mismatches.
- Ticket templates and recurring schedules apply the same rule. A template or schedule whose priority no longer matches its effective board is refused on save, and a recurring occurrence that would generate a mismatched ticket fails instead of creating it.

## 2026-11-08 — Opportunity stage evidence can cite an interaction or document

**Affected endpoint:** `POST /api/v1/opportunities/{id}/evidence`

A qualification declaration can now point at the record that supports it, such as the call where the budget was confirmed or the proposal that was sent, so reviewers can see why a stage was reached.

**Changes:**

- The request body accepts optional `refType` (`interaction` or `document`) and `refId` (UUID). Send both or neither; sending only one returns `400`.
- The cited source must belong to the opportunity: an interaction linked to the deal, or a document attached to it. A source from another deal or tenant returns `400`.
- A citation is context only. It does not advance the opportunity's stage, and omitting it keeps the previous request shape.
- A new declaration replaces the active user declaration for the same checkpoint. If the cited interaction or document is later deleted, the evidence entry stays and is shown as **Source removed** in the app.

## 2026-11-07 — Contracts API: client assignment on create, full CRUD, and assignment routes

**Affected endpoints:** `POST /api/v1/contracts`; new `GET|PUT|PATCH|DELETE /api/v1/contracts/{contractId}`; new `GET|POST /api/v1/contracts/{contractId}/assignments` and `GET|PUT|PATCH|DELETE /api/v1/contracts/{contractId}/assignments/{clientContractId}`

A contract only shows up in **Billing > Client Contracts** when it has a client assignment (a `client_contracts` row). The old `POST /contracts` wrote the contract header alone, so contracts created over REST existed but were invisible in the product. The contracts API now creates contracts the way the UI wizard does and exposes the assignment as its own sub-resource.

**Changes:**

- `POST /contracts` now **requires** `client_id` and `start_date` (missing either returns `400`). In one transaction it writes the contract header, the client assignment, and any contract lines passed in the optional `lines` array (`contract_line_id`, optional `custom_rate`, `display_order`; up to 100). If any line is invalid, nothing is written. The body also accepts the assignment terms the wizard stores: `billing_profile_id`, `renewal_mode` (`none`/`manual`/`auto`), `notice_period_days`, `renewal_term_months`, `use_tenant_renewal_defaults`, the `renewal_ticket_*` and `renewal_due_date_action_policy` settings, and `po_required`/`po_number`/`po_amount`. `start_date` and `end_date` accept a full ISO datetime or a plain `YYYY-MM-DD`.
- `GET /contracts/{contractId}` returns the contract with its assignments and contract lines (`404` if unknown).
- `PUT /contracts/{contractId}` (and its alias `PATCH`) updates header fields only: `contract_name`, `contract_description`, `billing_frequency`, `status`, `is_active`. The body is strict, so sending `client_id` or `owner_client_id` returns `400`; ownership is not editable, matching the UI. The UI's rules apply: a system-managed contract returns `422`, and invoiced or expired restrictions return `409`.
- `DELETE /contracts/{contractId}` returns `204`, or `409` when invoices reference the contract, `422` for a system-managed default contract, and `404` when it does not exist.
- **Assignments:** `POST /contracts/{contractId}/assignments` assigns an existing contract to its owning client (`client_id` defaults to, and must equal, the owner). A second assignment returns `409` with the existing `client_contract_id`. `PUT`/`PATCH` on an assignment updates dates, renewal and PO terms; `is_active: true` activates a draft assignment **and** its contract header, like **Set to Active** in the UI. `DELETE` on an assignment returns `204`, or `409` when invoices reference it (end it with an update instead).
- **HATEOAS links** in contract responses now point at real routes. Links no longer double the path (`/contracts/contracts/{id}`), and no `patch` link is advertised where no PATCH route exists. `/contract-lines` item links also resolve.

**Migration note:** Contracts created through the old API without a client assignment are still invisible in the UI. Repair each one with `POST /api/v1/contracts/{contractId}/assignments` (with a `start_date`); it then appears under **Billing > Client Contracts**. Update any client that relied on `client_id` being the only required field to also send `start_date`.

## 2026-11-03 — Ticket templates over REST (and MCP)

**New endpoints:** `GET|POST /api/v1/tickets/templates`, `GET|PUT|DELETE /api/v1/tickets/templates/{templateId}`, `POST /api/v1/tickets/templates/{templateId}/instantiate`

Ticket templates (title, description, board, category, priority, ITIL values, tags, custom fields and a checklist) were a UI-only feature. They are now readable and writable over REST, and therefore visible to the MCP integration, so an automation can create a template once and apply it instead of creating a ticket and then posting each checklist item.

**Changes:**

- `POST /tickets/templates` takes the template fields plus the whole `checklist` array in one request. `PUT` replaces the template wholesale: omitted fields are reset and the checklist you send replaces the stored items, so read the template, edit it, and send it back. `PUT` also accepts `is_active` to activate or deactivate a template.
- `DELETE` returns `204`. It returns `409` ("Used by N recurring schedules …") while any non-archived recurring schedule still uses the template; deactivate it instead if you want to keep the schedules running.
- `POST /tickets/templates/{templateId}/instantiate` creates one ticket and returns it in the same shape as `POST /tickets`. Body: `client_id` (required), `contact_name_id`, `location_id`, `asset_ids`, `assigned_to`, `status_id`, `due_date`, `suppressContactNotifications`, `suppressInternalNotifications`. The ticket gets the template's tags, custom fields and checklist items and records `created_from_template_id`. Title tokens (`{{client}}`, `{{contact}}`, `{{due_date}}`, `{{month}}`, `{{year}}`) are filled in from the request.
- Templates can now be bound to one client: `client_id` on a template is `null` (every client) or one client UUID. `GET /tickets/templates?client_id=…` returns that client's templates plus the tenant-wide ones, and instantiating a client-bound template for a different client is refused with `400`. Deleting a client deactivates and detaches its templates; merging clients moves them to the surviving client.
- Permissions: `ticket_template:read` to list and read, `create`/`update`/`delete` for the writes, and `ticket:create` plus `ticket_template:read` to instantiate. Internal (MSP) callers only — the endpoints are not part of the client-portal API.

## 2026-11-02 — Tag assignment response fields corrected

**Affected endpoints:** `GET /api/v1/tags/{id}`, `GET /api/v1/tags/entity/{entityType}/{entityId}`, `POST /api/v1/tags/entity/{entityType}/{entityId}`, and `PUT /api/v1/tags/entity/{entityType}/{entityId}`

Tag assignment responses no longer include `board_id` or `created_by`. Those values are not required to identify or display an assignment. This removes both fields from the public assignment response and removes their use in REST assignment read-back; the reduced-schema test specifically verifies behavior when `tag_definitions.board_id` is absent. `created_by` remains used by the mapping write and UI authorization paths. Assignment responses continue to include `tag_id`, `tag_text`, `tagged_id`, `tagged_type`, `background_color`, `text_color`, `tenant`, and `created_at` when available.

**Compatibility and versioning decision:** This removes response fields and is a breaking change for clients that consume either field. The endpoint path remains under `/api/v1`; this correction ships with the `1.7.0` server release (version bump from `1.6.17`). Integrations must stop depending on `board_id` and `created_by` in assignment responses. The OpenAPI contract now describes the narrowed assignment shape.

The implementation also uses the same schema-safe assignment projection for entity GET, GET-by-ID, POST read-back, and PUT replacement. PUT replacement remains atomic on insertion or read-back failure.

This verifies tolerance of the exercised reduced schema. It does not identify the original undefined column reported by YourColo or establish that the customer incident is resolved; deployment evidence is still required.

## 2026-10-28 — Duplicate time sheets blocked per user and period

**Affected endpoint:** `POST /api/v1/time-sheets`

A time sheet is now unique per **tenant + effective owner + period**, where the effective owner is `user_id` from the body, or the caller when it is omitted (an explicit `user_id` equal to the caller is the same owner). The rule applies to sheets in every approval status, not only `DRAFT`, and is enforced by a database unique index as well as the endpoint.

**Changes:**

- The first `POST` for an owner and period is unchanged: `201` with the detailed time sheet payload.
- A further `POST` for the same owner and period (including a concurrent loser) creates nothing and returns `409`:
  ```json
  {
    "error": {
      "code": "CONFLICT",
      "message": "A time sheet already exists for this user and period"
    }
  }
  ```
- Previously it created an additional `DRAFT` sheet. Authorization is checked first: a caller without act-on-behalf rights for another `user_id` still gets `403`, never `409`.
- **Client recovery:** `GET /api/v1/time-sheets` filtered by `user_id` and `period_id` (when authorized) returns the existing sheet.
- The existing sheet's id, status, entries, comments and review history are preserved; a rejected duplicate request never resets it to `DRAFT`.

**Migration note:** On upgrade, surplus empty duplicate `DRAFT` sheets (no entries, comments, change requests or submission/approval data) are removed, keeping the sheet with history, or the lowest id when all are empty. If any owner and period holds two or more sheets with history, the migration stops without changing data and lists them for manual reconciliation.

## 2026-10-27 — Asset maintenance schedule request contract corrected

**Affected endpoints:** `POST /api/v1/assets/{id}/maintenance`, `PUT /api/v1/assets/maintenance/{scheduleId}`

Both endpoints previously advertised request fields that do not exist on `asset_maintenance_schedules`, so every create failed with a `500` database error. The request contract now matches the UI and database columns. See [asset-maintenance-schedules.md](asset-maintenance-schedules.md) for the full contract.

**Changes:**

- `POST` now requires `schedule_name`, `maintenance_type`, `frequency`, `frequency_interval`, `schedule_config`, and `next_maintenance`. `description` and `is_active` are optional.
- Field renames: `schedule_type` → `maintenance_type`, `notes` → `description`, `start_date` → `next_maintenance` (stored as supplied, not advanced by the interval). `end_date` and `assigned_to` are removed; `created_by` is taken from the authenticated caller.
- `maintenance_type` gains `corrective`.
- Legacy and unknown fields now return `400 VALIDATION_ERROR` instead of being dropped. On `PUT`, response-only fields (`schedule_id`, `asset_id`, `tenant`, `created_by`, `created_by_name`, `created_at`, `updated_at`, `last_maintenance`, `archived_at`) are accepted and ignored, so a row read from `GET` can be sent back as-is.
- `frequency: "custom"` now has recurrence logic. It requires a rule at `schedule_config.recurrence` (`unit` of `days`/`weeks`/`months`/`years`, multiplied by `frequency_interval`, with optional `weekdays` for weeks or `days_of_month` for months). The rule is validated on `POST`, and on `PUT` against the merged row; a `custom` schedule without a rule returns `400`. Recording maintenance against a `custom` schedule previously failed with a validation error.
- `next_maintenance` must be an ISO 8601 UTC timestamp with a `Z` suffix. Values with a numeric offset (for example `-04:00`) return `400`.
- `POST` creates the schedule, its upcoming notification, and the initial open occurrence (when active) in one transaction. `PUT` changes to `next_maintenance` move the open occurrence and unsent notifications; disabling cancels the open occurrence and re-enabling an unarchived schedule opens one.
- Response objects now expose `schedule_name`, `description`, `maintenance_type`, `created_by`, `archived_at`, and `created_by_name`; `start_date`, `end_date`, `notes`, `assigned_to`, and `assigned_user` are gone.

**Migration note:** Update clients and MCP tools to send the corrected field names. Existing `custom` schedules that have no `schedule_config.recurrence` still cannot be completed; add a rule with `PUT` to make them recur.

## 2026-10-27 — Time sheet create/update fixed; act-on-behalf enforced on create

**Affected endpoints:** `POST /api/v1/time-sheets`, `PUT /api/v1/time-sheets/{id}`

**Changes:**

- API keys/users without act-on-behalf rights can no longer create time sheets for other users. `POST` with a `user_id` other than the caller's now returns `403` unless the caller has `time_sheet:approve` and either `time_sheet:read_all` or manages that user. Creating a time sheet for yourself is unchanged.
- `POST` and `PUT` no longer fail with a database error: they wrote `created_at`/`updated_at` columns that `time_sheets` does not have.

## 2026-10-17 — Time entries resolve contract lines; delete reverses billing usage

**Affected endpoints:** `POST /api/v1/time-entries`, `PUT /api/v1/time-entries/{id}`, `DELETE /api/v1/time-entries/{id}`, `DELETE /api/v1/time-entries/bulk`

Time entries written through the REST API now use the same write path as the UI: billable entries are linked to a contract line, the origin of the link is recorded, and bucket usage is drawn.

**Changes:**

- `POST` and `PUT` accept new optional body fields `contract_line_id` (uuid) and `tax_rate_id` (uuid, nullable). When `contract_line_id` is omitted and exactly one contract line is eligible, it is chosen automatically; with no eligible line the entry is saved unresolved.
- `POST` and `PUT` can now return `400` when the line cannot be chosen:
  ```json
  {
    "error": {
      "code": "VALIDATION_ERROR",
      "message": "…",
      "details": {
        "reason": "contract_line_ambiguous" | "contract_line_not_eligible",
        "eligible_contract_lines": [{ "contract_line_id": "…", "contract_line_name": "…", "contract_line_type": "…", "contract_id": "…", "contract_name": "…", "has_bucket": true }]
      }
    }
  }
  ```
  Retry with `contract_line_id` set to one of the listed candidates.
- `DELETE /api/v1/time-entries/{id}` and `DELETE /api/v1/time-entries/bulk` now reverse the bucket usage draw and the hour-block burn made by the deleted entry (same as deleting in the UI). Previously they left the usage in place, so bucket totals overstated what was still linked.

**Migration note:** Bucket usage left stale by earlier API deletes is not corrected retroactively.

## 2026-10-03 — Service category `display_order` now persisted on create/update

**Affected endpoints:** `POST /api/v1/categories/service`, `PUT /api/v1/categories/service/{id}`, `GET /api/v1/categories/service`, `GET /api/v1/categories/service/{id}`

Previously, creating a service category through the REST API always set `display_order` to `0`, regardless of the value supplied. Categories created entirely through the API therefore piled up with the same order value and sorted unpredictably.

**Changes:**

- `POST /api/v1/categories/service` now accepts an optional `display_order` integer (>= 0). When omitted, the new category is appended with `max(display_order) + 1` across the tenant — matching the behavior of the UI. An explicit `0` is honored as provided.
- `PUT /api/v1/categories/service/{id}` now persists `display_order` when supplied. A PUT that omits `display_order` leaves the existing value unchanged.
- `display_order` is present on all read responses for service categories (`GET` collection and single).

**Migration note:** Categories created via the API before this fix all have `display_order = 0`. Their relative order is unaffected by this change — the fix only applies to new creates and explicit updates. If you want to establish a deliberate order for existing categories, PUT each one with the intended `display_order` value.

## 2026-09-18 — Ticket bundle status propagation

**Affected endpoints:** `PUT /api/v1/tickets/{id}`, `PUT /api/v1/tickets/{id}/status`

- Both endpoints now accept an optional boolean `propagateToChildren`.
- `PUT /api/v1/tickets/{id}` and `PUT /api/v1/tickets/{id}/status` now propagate a status change to child tickets when the target is a `sync_updates` bundle master. Previously the REST path performed no propagation; this is a behaviour change for API callers that update such a master's status.
- A status change that crosses the open/closed boundary on a `sync_updates` master with at least one affected child returns `409 CONFLICT` when `propagateToChildren` is omitted. The error body is:
  ```json
  {
    "error": {
      "code": "CONFLICT",
      "message": "…",
      "details": {
        "reason": "bundle_propagation_confirmation_required",
        "crossesBoundary": "close" | "reopen" | null,
        "affectedChildren": [{ "ticket_id": "…", "ticket_number": "…", "title": "…", "is_closed": false }],
        "unaffectedChildren": [{ "ticket_id": "…", "ticket_number": "…", "title": "…", "is_closed": true, "reason": "already_closed" | "independently_closed" | "already_open" }]
      }
    }
  }
  ```
  Retry with `propagateToChildren: true` to close/reopen the affected children with the master, or `false` to change the master only.
- Reopening a master only reopens children that the master's close closed. Children closed independently (before bundling, or added closed) stay closed.
- No backfill: existing bundles have no propagation records, so the first master reopen after this deploy reopens no children via propagation. This is the safe direction — nothing is reopened unexpectedly.
