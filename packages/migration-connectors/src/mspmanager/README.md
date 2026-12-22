# mspmanager-odata

Converts a directory of saved N-able MSP Manager feeds into one AMP package.

The source is MSP Manager's Public API: OData v4 at `api.mspmanager.com/odata`,
whose shape is published at `$metadata` and `swagger/v1/swagger.json`. The
account needs a role with the **Read data via Public API** permission.

The connector itself never touches the network. `alga-migrate pull mspmanager-odata
<out-dir>` downloads the feeds (read-only `GET`s, paged to the end), then
`alga-migrate` hands the directory to this connector. Feeds saved by hand from
Excel or Power BI — the route N-able documents for reporting — work too: save
each feed as CSV or XLSX under the feed's name.

## Browser import

In **Settings → Migrations**, upload the complete set using the **N-able MSP
Manager** source. No terminal or prebuilt AMP package is required. Keep the
same **Source account key** for subsequent exports, including corrected files;
changing it means a different source account. File checksums describe package
content separately from the ledger identity, so equivalent or corrected exports
do not duplicate existing source GUIDs. Existing imported records are skipped,
not updated. Conversion warnings are translated in the browser using diagnostic
codes and structured feed, row, and column context; CLI messages remain readable.

## Expected files

One file per feed, named after the feed with a `.json`, `.csv` or `.xlsx`
extension (`TicketsView.json`, `ticketsview.csv`, …; matching is
case-insensitive). JSON may be the OData envelope (`{ "value": [ … ] }`) or a
bare array. Spreadsheet headers may use any casing or separator
(`Customer Id`, `customer_id`, `CustomerId` all resolve). The eight core feeds below are required.

Alternatively, one Excel workbook holding the feeds as separate worksheets: the
single `.xlsx` in the directory that is not named after a feed. A worksheet
named after a feed (any casing or separator, with or without the ` (2)` suffix
Excel adds to a repeated query name) is that feed. Other worksheets are
recognized by their columns: the feed's own id must be the first column and the
sheet must carry at least three quarters of the feed's mapped columns. A sheet
that only references a feed, or a plain table such as `Tickets` in place of
`TicketsView`, is not taken for the feed. Worksheets that match no feed are
ignored and listed when a feed is missing. A feed present both as a file and as
a worksheet is refused.

Unmapped columns are not discarded: they are preserved as AMP
`custom_field_values`, which an operator maps onto asset-type fields during
configuration. Ids are GUIDs, so reference columns resolve directly against the
other feeds in the same directory.

### Customers → organizations

| Column | AMP column |
| --- | --- |
| `CustomerId` | `source_record_id` |
| `CustomerName` | `name` |
| `PhoneMain` | `phone` |
| `StartDate` | `created_at` (the client's tenure, not the import time) |

`EmailDomain`, `ReferenceId` and `AccountingRefName` are preserved in
`extension_json`, with the same canonical keys for PascalCase and camelCase
input in JSON, CSV, and XLSX.

### Locations → locations

| Column | AMP column |
| --- | --- |
| `LocationId` | `source_record_id` |
| `CustomerId` | `organization_package_record_id` (customer reference) |
| `LocationName` | `name` |
| `Address1` / `Address2` | `address_line1` / `address_line2` |
| `City` | `city` |
| `State` | `region` |
| `Zip` | `postal_code` |
| `Country` | `country_code` |
| `PhoneMain` | `phone` |

### Contacts → contacts

| Column | AMP column |
| --- | --- |
| `ContactId` | `source_record_id` |
| `CustomerId` | `organization_package_record_id` (customer reference) |
| `LocationId` | `location_package_record_id` (location reference) |
| `FirstName` / `LastName` | `first_name` / `last_name` |
| `EmailAddress` | `email` |
| `Title` | `title` |
| `PhoneMain` | `phone` |

`PhoneMobile` is preserved as a custom field value: an AMP contact carries one
phone number, and a real mobile number should not vanish silently.

### AssetsView → assets

| Column | AMP column |
| --- | --- |
| `AssetId` | `source_record_id` |
| `CustomerId` | `organization_package_record_id` (customer reference) |
| `LocationId` | `location_package_record_id` (location reference) |
| `AssetName` | `name` |
| `AssetClassName` | `asset_type_name` (mapped to an Alga asset type at preflight) |
| `SerialNumber` | `serial_number` |
| `Manufacturer` | `manufacturer` |
| `ModelNumber` | `model` |
| `PurchaseDate` | `purchase_date` |
| `WarrantyExpiryDate` | `warranty_ends_on` (native asset warranty end date) |

IP/MAC addresses, operating system, CPU, RAM and the rest
of the inventory columns are preserved as custom field values.

### TicketsView → tickets

The **view**, not the plain `Tickets` entity: only the view carries
`CustomerId`.

| Column | AMP column |
| --- | --- |
| `TicketId` | `source_record_id` |
| `TicketNumber` | `source_ticket_number` |
| `TicketTitle` | `title` |
| `TicketDescription` | `description` |
| `TicketCustomStatusName`, else `TicketStatusName` | `status_name` |
| `TicketPriorityName` | `priority_name` |
| `TicketIssueTypeName` / `TicketSubIssueTypeName` | `category_name` (joined with ` / `) |
| `CustomerId` | `organization_package_record_id` (customer reference) |
| `LocationId` | `location_package_record_id` (location reference) |
| `ContactId` | `requester_package_record_id` (contact reference) |
| `CreatedDate` | `created_at` |
| `UpdatedDate` | `updated_at` |
| `CompletedDate` | `closed_at` |

`TicketNumber` is the number the customer quotes. Alga keeps its own
`ticket_number` and records the MSP Manager one beside it, where it shows on
the imported ticket and is findable by search immediately after apply. Imported
source-number links are portal-visible; private origin links created by other
writers are excluded from the shared search document.

### TicketsNotes + TicketsResponses → ticket_comments

Both feeds land in `ticket_comments`. Their ids are distinct GUIDs, so they
never collide.

| Column | AMP column |
| --- | --- |
| `TicketNoteId` / `TicketResponseId` | `source_record_id` |
| `TicketId` | `ticket_package_record_id` (ticket reference) |
| `Description` | `body` |
| `IsPrivate` (notes only) | `is_internal` |
| `CreatedDate` | `created_at` |
| `FromAddress` matching one unambiguous exported contact | `author_package_record_id` |
| otherwise the `Users` name, else `FromDisplay`, else the address local part | `author_name` |
| the matched contact's `Customers` name, or the ticket's customer when the sender is on one of its domains | `author_organization` |

A response is what the customer was sent, so it is always client-visible. A
note is internal only when MSP Manager marked it private.

An author's organization is only carried when a feed states it: the customer a
matched contact belongs to, or — for a sender who is neither a contact nor an
exported technician — the ticket's customer, and then only when the address is
on that customer's `EmailDomain` or on the domain of one of its contacts. No
feed says who a technician works for, so their notes carry no organization and
the import labels them for where the history came from instead.

Email matching ignores casing and surrounding whitespace. An email shared by
distinct contacts never selects the first contact: the comment retains its
source author as text. This also applies when a `UserId` lookup supplies the
email. An ambiguous sender address cannot be overridden by a different contact
matched through the Users feed.

### Users (lookup only)

Include this required feed even if it has no rows. It resolves `UserId` to a
note author's name or a time entry technician's identity. The import creates
no Alga users. Map technicians to existing users in Configure.

## Value conventions

- `CreatedDate`, `UpdatedDate` and `CompletedDate` are OData `DateTimeOffset`,
  so they carry their own offset and convert to RFC 3339 UTC unambiguously.
- Date-only AMP columns (`purchase_date`, `starts_on`, `ends_on`) keep the calendar date as written.
  N-able documents some date fields as local time, so shifting them by a zone
  this connector cannot know would move real dates.
- The public schemas type `Description` as a string without declaring HTML or
  plain text. Plain text is retained. A body that looks like HTML is reduced to
  its words — block tags become line breaks, `script`/`style` content is
  removed, common entities are decoded — and one
  `MSPM_RICH_TEXT_FLATTENED` diagnostic per feed records that formatting and
  inline images were not carried.
- A row missing a column AMP requires (a ticket with no title, a contact with
  no email) is skipped with a `CSV_MISSING_REQUIRED` diagnostic rather than
  producing an invalid package.
- The package namespace is `mspmanager:<namespace>`, where `<namespace>`
  identifies the source account. Reuse the same namespace for later exports of
  the same account so Alga's idempotency ledger recognizes already-applied
  records.

The [OData metadata](https://api.mspmanager.com/odata/$metadata), checked on
2026-12-03, declares `CreatedDate` on `TicketView`, `TicketNote` and
`TicketResponse` as `Edm.DateTimeOffset`. Use that metadata for response history:
the OpenAPI `TicketResponse` model omits `CreatedDate` and `UserId`, while the
OData entity includes both. The connector accepts those fields when present;
it does not invent a timestamp when an export omits one.

## Optional feeds

- `ServiceItems` maps each `ServiceItemId` and `CustomerId` to an inactive draft
  contract. Names, descriptions, dates and source status travel with it. AMP
  extensions retain hourly rates, limits, renewal codes and the original
  `RenewalPeriodName`. Weekly, monthly, quarterly and yearly periods set the
  billing frequency. Other periods become monthly on the draft, with a warning.
  The client assignment
  stays inactive. Open **Billing → Client Contracts** and select **Resume** to
  review dates and add services before manual activation. A missing start date
  defaults to the tenant's import date or an earlier end date.
- `ServiceItemRates` maps `ServiceItemRateId`, `RateName` and `Rate` to named
  service prices. The pull reads the collection via `ServiceItems?$expand=ServiceItemRates`.
  Uploads may include `Currency` (ISO code). Otherwise configure the tenant currency.
  The import skips rates even when Price Books is enabled. Download the rates
  in preflight and review them separately in Price Books if available.
- `TicketTimeEntriesView` includes `TicketTimeEntryId`, `TicketId`, `UserId`,
  `StartTime`, `EndTime`, `TimeActualHrs`, `Description` and `IsBilled`.
  Configure maps technicians identified through Users to active MSP users.
  Unmapped work is skipped. Imported time is nonbillable MSP history. Client-side
  technicians cannot see these entries or their notes.
- `TicketsAttachments` supplies `TicketAttachmentId`, `TicketId`, `FileName`
  and `Size` in bytes. Each available row creates an `attachment_unreadable`
  exclusion naming the ticket, file and size. The API provides no file contents.
  Without metadata there is no file inventory. Transfer files separately.

Time and attachment metadata follow the selected tickets. The pull reads both
service feeds in full. Technician accounts, knowledge base items (including
credentials), bills, invoices, projects, queues and assignments stay in MSP Manager.

Preflight reports the source package's available history and warns about dates
that fail the same rules used by ticket/comment creation. Results count values
verified against saved destination records, excluding rejected dates, conflicting
numbers and failed rows. Silent imports update the search index in the same
transaction as the ticket and identity ledger; they emit no ticket events.
