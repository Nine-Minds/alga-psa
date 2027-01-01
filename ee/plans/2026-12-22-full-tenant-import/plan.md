# Everything in the full tenant export and import

Goal: one tenant is exported and all of its data is imported into another, new one from the screen.
The import itself is described in `docs/reference/amp/workspace-import.md`. This plan is about what the
AMP format carries. Each part adds a minor version of its own and can be released when it is merged.
Older packages stay readable, and what is not carried yet stays declared
(`packages/jobs/src/lib/migrations/uncarriedRecords.ts`).

| Part | Format | Areas (`uncarriedRecords.ts`) | Needs |
| --- | --- | --- | --- |
| 1, done | AMP 2.8 | `suppliers`, `stock`, `purchasing`, `sales_orders`, `materials`, `billing_layouts`, and the product catalog | |
| 2, done | AMP 2.9 | `contract_pricing` (11 tables), `usage_totals` (3), `discounts` (3), `special_tax_rules` (3), `external_tax` (1), `billing_access` (2) | Part 1: services that are products |
| 3, done | AMP 2.11 | `contract_templates` (23) | Part 2: a template copies buckets, prepaid blocks and discounts |
| 4, done | AMP 2.12, Enterprise | `marketplace_pricing` (11 of 12) with offers and costs that have no connection (2), and `marketplace_renewals` (1) from the areas below | Part 2: unit pricing revisions |
| Audit log, done | AMP 2.13 | `audit_logs`. It was in no area: the fixture of `workspaceTableCoverage.test.ts` listed it as a log | |

`price_list_drafts` (`catalog_price_book_staged_prices`) stays behind and stays declared: the prices belong to a price
book import that is still open at the source, with its file, matches and reviewer.

## Areas outside billing

`ACCEPTABLE_AREAS`, in five parts with a card each. Part 1 came before the contract templates and took 2.10; the others
come at the end of the series. None of them blocks an import: what is missing is declared.

| Part | Areas | Arrives |
| --- | --- | --- |
| 1, done, AMP 2.10 | Missing fields of carried records, `tags`, `custom_fields` | Unfinished SLA clocks paused |
| 2 | `ticket_templates`, `recurring_tickets`, `ticket_followers`, `comment_time`, `board_rules`, `canned_responses`, `time_sheet_notes` | Recurring definitions inactive, with the record of past occurrences, so that switching one on does not create past tickets again. Auto-close and notification rules disabled. The reminder state per ticket (`board_notification_rule_escalations`) stays behind |
| 3 | `project_templates`, `client_relationships`, `portal_content`, `shared_calendars`, `technician_capacity`, `saved_views`, `document_templates`, `notification_settings`, `email_setup`, `workflow_data` | Inbound rules off, with their provider list cleared. Workflow schedules disabled, without runner ids |
| 4 | `opportunities`, `surveys`, `service_requests`, `marketing` | Reminder clocks reset, survey triggers off, sequences and enrollments paused, scheduled posts unscheduled. Consent and suppressions as they were |
| 5 | `asset_tracking`, `software_licenses`, `access_policies`, `report_schedules`, `call_records`, `assistant_chats` | Check-outs without drawing stock again, reminders off, schedules paused. Access policies and calls: see below |

### Details that wait for a part

They stay declared (`UNCARRIED_DETAILS`) until the part that carries what they point at.

| Part | Detail |
| --- | --- |
| 2 | Bundle and duplicate links of a ticket |
| 3 | Portal visibility group of a contact, calendar of a calendar entry, template a document was made from, inbound ticket defaults of a client or contact |
| 4 | Opportunity of a quote or interaction, service request condition of a checklist rule |
| 5 | Holder of an asset, check-out behind a stock movement, custody behind a return |

### What stays at the source for good

Listed on the export and the import screen, each with its own reason (`STAY_BEHIND_REASONS`).

| Area | Why |
| --- | --- |
| `webhooks` | They hold signing secrets |
| `extensions` | An extension is installed in each workspace separately, and its data belongs to that installation |
| `monitoring_alerts` | Alerts and rules belong to a monitoring connection. A maintenance window can exist without one, but it only silences alerts that do not travel |
| `email_senders` | An address is verified for one workspace, and the routing depends on the verified addresses |
| `report_runs` | Only a log of past runs. It holds no secret and no connection |

Links that were emailed to customers stay behind too, because an open link holds an access token: open survey
invitations (part 4) and asset acceptance requests (part 5). The answers and decisions already given travel.

### Open for part 5

- **Access policies: the operator decides.** They only take access away: "Bundle rules only ever narrow what RBAC granted,
  so 'no rules' means 'unrestricted'". If they arrive unassigned, imported people can see more than they could at the
  source until an admin assigns the policies again. The plan of part 5 compares that with keeping the assignments.
  Either way the admin is told before the import starts. Until then the area is listed as not carried.
- **Calls and AI conversations** travel as read-only history, without the raw data of the phone provider. Recordings and
  transcripts that were saved can be files and documents of the workspace itself: keep the link from the call to them.
  Leaving them out is a question for the operator.
- A background job picks up calls that wait for a recording or for a voicemail ticket. Imported calls arrive with both
  marks cleared, and the nothing-is-sent test covers that job.

## Columns of carried records that are still left out

`ampWorkspaceBillingDetail.db.test.ts` pins this list.

| Column | Part |
| --- | --- |
| `credit_tracking.refund_origin_leg_id`, `invoices.refund_origin_leg_id`, `transactions.refund_origin_leg_id` | never: state of the payment provider |

## How to add a part

1. `migration-spec`: the entities in `workspace.ts` with a table list of their own, the columns added to
   earlier tables in `compatibility.ts`, the new minor. Add both to `AMP_BILLING_TABLES` and
   `AMP_ADDITIVE_COLUMNS`, never to the list of an earlier minor.
2. `migration-sdk`: a row in the version gates of `validator.ts` and `builder.ts`.
3. `jobs`: the mapping, the matching rules for rows a new tenant can already hold, a decision per table in
   `tenantImportFreshness.ts`, totals beside `reconcileCommerce.ts`, and what a package of the previous
   minor may lack in `workspaceTransferPreflight.ts`. Tables that only Enterprise has also go into
   `AMP_OPTIONAL_DOMAIN_TABLES`.
4. Move the area from `BLOCKING_AREAS` to `RETIRED_AREAS`, so that older exports still read.
5. Labels in every locale, the dictionary, and a database suite that compares every row.

## Open for the first marketplace provider

No provider can be connected yet (`registry.ts` has none), so this could not be tested against a real one.

- **Link held rules again.** An imported rule or quantity link that names a provider's offer or subscription is
  `inactive`, with `metadata.held_by_import.waits_for`. The names in it are the unique key of
  `marketplace_external_identities` without the connection. When a feed brings an offer or a subscription mapping with
  these names, find the rules that wait for it.
- **Switching them on.** `held_by_import.status_at_source` says whether the rule was active. Switch it on only after the
  product's own checks for overlaps and billing holds, and remove the note. Until this exists, the admin sets the
  offer or subscription again by hand, and the held row stays inactive.
- **Rules that name no offer.** `waits_for.offer.implied` marks a rule that calculates from the offer its product is
  linked to. Link the provider's offer to the product and switch the rule on, but set no offer on the rule: at the source
  it followed the product.
- **Links with `procured` or `assigned` quantity.** `marketplace_contract_bindings_subject_required_check` takes none
  without a subject mapping, whatever its status. To hold them like the others, the check has to allow a row that is not
  active. Then `marketplace_quantity_applications` and the issues of such links can travel too.
- **The operator command refuses what is left out.** Every group of marketplace records that stays behind is declared like
  billing data. That includes renewal rules for one connection, which were acceptable before 2.12. Decide which of them
  an operator may accept, or a workspace with a provider cannot be moved by command.

## Open after the audit log

- **Changes nobody records.** Roles and role assignments, users, invoices edited in the app, payments and applied credits,
  contracts, clients and tax settings leave no entry (list in `docs/reference/amp/workspace-import.md`). An auditor will ask
  for them. A card of its own has to add the writers.
- **Role changes are lost.** `PermissionRoleService.logAuditEvent` writes to `access_control_audit_log`, which no migration
  creates, and does nothing when the table is missing.
- **Restored price books.** `priceBooks.ts` rebuilds the published rates of a book from its `price_book_row_detached`
  entries by ids of the source. After an import it finds none, before and after this part.
- **Size of the CSV ZIP.** Files over `DEFLATE_MAX_BYTES` are stored uncompressed: 243 MB for 300,000 entries. Compressing
  in chunks in `ZipFileWriter` would shrink that a lot, if tenants come near the storage limit per file.

## Found while building the audit log

- Measured with 300,000 entries that travel and 300,000 that stay: 30 s for both formats, heap 176 MB (147 MB without),
  831 MB resident, package 315 MB, ZIP 243 MB. Reading uses the primary key, 20 to 45 ms per page of 2,000. Import: 20,000
  entries in 125 s.
- A record type that is read page by page belongs in `STREAMED_EXPORT_ENTITIES`. The estimate, the memory guard and the
  generic loop all skip it.
- `document_folders`, `document_links` and `asset_links` may point at every record type, which made a cycle with entries
  that are applied last. An audit entry is no link target (`AMP_LINK_TARGETS`).
- The import of workflow history names the importing admin as the user of its audit rows. Not changed here.

## Found while building part 4

- Offers and costs from a price list have no connection. They were neither carried nor declared before. Costs entered for
  an offer of a connected provider are declared now.
- An active quantity link without cost evidence holds charges back from the invoice
  (`evaluateContractItemBillingHoldPure`), so the import must never restore one switched on with its offer missing.
- `marketplace_invoice_evidence_snapshot_segments` has no foreign keys, but takes no empty service, client, contract or
  quantity link. A row whose record is gone names itself there, as revisions do since part 2 (`NAMES_ITSELF`).
- The version stamps of draft invoice evidence are hashes of ids of the source, so finalizing would fail with them.
- Every other missing table stops an import. `AMP_OPTIONAL_DOMAIN_TABLES` is the exception, and a part that adds an
  Enterprise table has to put it there, or no Community installation can import a package of that minor.
- One product can have one active rule, and a rule that names no offer needs a product with exactly one linked offer
  (`resolveSelectedOfferForEvaluation`). So a matched product takes the source's rules, offers and costs whole. Its own are
  switched off, unlinked or superseded (`replaceMarketplacePricing`), or the charge would be held back.
- A rule can depend on a provider without naming it. The export follows the evaluation order of the product at every
  moment something changes (`providerOffers`) and names the offer as `implied`, so such a rule arrives switched off too.
- `content_fingerprint` of a cost is text with the ids of its offer and author, not a hash, and the key of a typed-in offer
  holds its vendor. They are mapped (`COMPOSED_TEXTS`). A test fixture with invented fingerprints hid that.
- `workspaceJsonWriters.test.ts` reads the code that writes the documents and finds keys that hold an identity. Four keys of
  marketplace documents were found only that way.
- The Citus suites build the Community tables only, so the new suite is not among them.

## Found while building part 1 of the areas outside billing

- The co-managed export must not change. A new table goes into `AMP_TENANT_OWNER_TABLES` and a new field into
  `TENANT_OWNER_FIELDS`.
- Merged clients, comments written by the system, the last audit result of an asset and the label of a contact's primary
  email were neither carried nor declared. The pinned list in `ampWorkspaceRecordDetails.db.test.ts` finds such columns
  now: a new column of a carried record has to be carried, declared or left behind on purpose.
- A `jsonb` column can hold a plain text, such as the default of an invoice custom field. It is exported as JSON, or the
  value is lost.
- Nothing resumes SLA clocks in bulk. In Enterprise a clock belongs to a Temporal workflow, which an imported ticket does
  not have: resuming one starts it (`TemporalSlaBackend.ts`).
- Imported workflows arrive paused, but one the admin made before the import does not, and due dates travel. The review
  names those that start from a date. Later parts that carry a date the daily scan reads (check-outs in part 5) have to
  look at this again: a due check-in also sends mail.
- `slaTimerHandler` reads `is_24x7` from `sla_policies`, which has no such column. In Community the SLA timer therefore
  fails for every running ticket and sends no threshold notices. Not changed here.

## Found while building part 3

- The template wizard makes a template line and a contract line with one id, and the product finds the second by the id
  of the first. The importer gives both the same new id; reconciliation checks it.
- `contract_template_prices.slot_key` is made of the ids of the line, service and bucket. It is made again on import and
  has to be named in `COLUMNS_LEFT_BEHIND`, or every template with a second currency is declared as incomplete.
- A price can disagree with its own key. Nothing in the product finds it then, but it is an amount somebody typed, so it
  is declared (`unmatched_prices`). A price whose service or bucket was deleted is left out like other leftovers.
- `contract_template_prices` and `contract_line_preset_services` have no foreign key on the service, so deleting a service
  leaves their rows behind.
- A default discount in `template_metadata` can name a deleted line or service. An empty value there reads as a discount
  that was never filled in, so the zero id takes its place and the result counts it.
- A template bucket keeps the id of a deleted calendar, and a check wants a calendar whenever there is an after-hours
  multiplier. The exporter clears both.
- Presets have no currency. Their amounts are plain integers in the format, not money of a currency.
- `contract_templates` is both an area of older packages and an entity now. A statement about an entity of such a name
  needs `fields`, or the screens show it as the whole area.

## Found while building part 2

- Tables without a tenant column go through `ownRows` everywhere a loop reads or writes any mapped table. That
  includes the count in the export dialog (`tenantExportActions.ts`): when it fails, nobody can start an export.
- `adjustment_source_id`, `revision_id` and the authors of revisions name a record of one of several types, or a
  plain word, and nothing says which. `lookedUpLinks.ts` looks the type up at export.
- The database takes no contract block without its purchase or period, so that link cannot be deferred: the
  purchase's links to blocks are. For packages before 2.9 the import adds a finished purchase.
- A client's first billing profile has to be the default one after every record, not only at the end. An import
  stopped when another profile came first; default profiles are written first now.
- Deleting a contract line or a discount leaves `contract_line_discounts` behind, and a deleted portal user its
  billing profiles. Such rows are left out like the layout assignments of part 1.
- Deleting a contract, a contract line or a client's assignment leaves dated prices, their history, adjustments and
  usage behind. They are left out too, or a tenant that deleted a contract would read that money is missing. Two
  kinds stay declared: what an invoice was made from, and an adjustment or usage total that lost only its
  configuration, because billing finds those by their line. An adjustment without its assignment must not travel:
  with the link cleared, it would be billed to whichever client uses the line.
- Removing a line from a contract (`removeContractLine` in `contractLineRepository.ts`) keeps its services and
  configurations. They travel since 2.7 and are still named as missing then, with the usage prices of such a
  configuration. Not changed here.
- `billing_profile_contacts` and `client_portal_user_billing_profiles` have no matching rule. Clients, contacts and
  billing profiles of a package are always created new, so none of their rows, nor their one manager, can be there before.
- Only the bucket period that is running is recalculated, every night. An entry that changes adds or takes away its own
  minutes, so a past period that was off at the source stays off.
- `csvTaxImportService` writes `external_tax_imports` without an invoice, which the column refuses. Not fixed here.

## Found while building part 1

- A chosen layout can be a built-in one. Its id differs per installation, so it travels by code.
- A stock count writes its movements as `manual` with the count as their source, so `manual` has a reference too.
- Loans (`loan`) point at check-outs like `checkout` does, and `rma_cases.custody_id` at the custody record of
  an asset. All three wait for the asset card and are declared as details.
- Deleting a material, a document or a quote layout leaves its id behind in other rows. Such an id points at
  nothing and is dropped by the exporter with a log line, not declared as missing money.
- Deleting a client leaves its layout assignments behind too. There the client is the scope of the row and
  the database refuses a scope without one, so the exporter leaves out the whole row.
