# connectwise-psa-csv

Converts a directory of ConnectWise PSA (Manage) CSV exports into one AMP
package. The six core exports below are required. The additional exports are optional.

## Expected files and columns

Each file needs a header row with exactly these column names (extra columns
are preserved into each record's `extension_json`).

### companies.csv → organizations

| Column | AMP column |
| --- | --- |
| `Company_RecID` | `source_record_id` |
| `Company_Name` | `name` |
| `Website_URL` | `website` |
| `PhoneNbr` | `phone` |

### sites.csv → locations

| Column | AMP column |
| --- | --- |
| `Site_RecID` | `source_record_id` |
| `Company_RecID` | `organization_package_record_id` (company reference) |
| `Site_Name` | `name` |
| `Address_Line1` | `address_line1` |
| `Address_Line2` | `address_line2` |
| `City` | `city` |
| `State_ID` | `region` |
| `Zip` | `postal_code` |
| `Country` | `country_code` |

### contacts.csv → contacts

| Column | AMP column |
| --- | --- |
| `Contact_RecID` | `source_record_id` |
| `Company_RecID` | `organization_package_record_id` (company reference) |
| `First_Name` | `first_name` |
| `Last_Name` | `last_name` |
| `Email` | `email` |
| `Phone` | `phone` |
| `Title` | `title` |

### service_tickets.csv → tickets

| Column | AMP column |
| --- | --- |
| `SR_Service_RecID` | `source_record_id` and `source_ticket_number` |
| `Company_RecID` | `organization_package_record_id` (company reference) |
| `Contact_RecID` | `requester_package_record_id` (contact reference) |
| `Summary` | `title` |
| `Detail_Description` | `description` |
| `Status_Description` | `status_name` |
| `Urgency` | `priority_name` |
| `SR_Board_Name` | `category_name` |
| `Date_Entered_UTC` | `created_at` |
| `Last_Update_UTC` | `updated_at` |
| `Date_Closed_UTC` | `closed_at` |

### ticket_notes.csv → ticket_comments

| Column | AMP column |
| --- | --- |
| `SR_Detail_RecID` | `source_record_id` |
| `SR_Service_RecID` | `ticket_package_record_id` (ticket reference) |
| `Contact_RecID` | `author_package_record_id` (contact reference) |
| `Detail_Notes` | `body` |
| `Internal_Flag` | `is_internal` (`Y`/`N` or `1`/`0`) |
| `Date_Created_UTC` | `created_at` |

### configurations.csv → assets

| Column | AMP column |
| --- | --- |
| `Config_RecID` | `source_record_id` |
| `Company_RecID` | `organization_package_record_id` (company reference) |
| `Config_Name` | `name` |
| `Config_Type` | `asset_type_name` |
| `Serial_Nbr` | `serial_number` |
| `Manufacturer_Name` | `manufacturer` |
| `Model_Nbr` | `model` |
| `Purchase_Date` | `purchase_date` (`M/D/YYYY` or `YYYY-MM-DD`) |

## Value conventions

- The `_UTC` date columns accept `M/D/YYYY H:MM[:SS]` (as ConnectWise exports
  them) or ISO timestamps; both convert to RFC 3339 UTC. Unparseable values
  are dropped with a warning in `package_diagnostics`.
- `SR_Service_RecID` is the number ConnectWise users quote, so it travels
  twice: as the import identity and as `source_ticket_number`. Alga keeps its
  own `ticket_number` and records the old number beside it, where it shows on
  the ticket and is findable by search.
- Reference columns (`Company_RecID`, `Contact_RecID`, `SR_Service_RecID`)
  carry ConnectWise record ids; the connector rewrites them to package record
  ids. References to records missing from the export are left as-is and
  reported by the AMP validator.
- The package namespace is `connectwise:<namespace>`, where `<namespace>`
  identifies the source instance (e.g. `connectwise:na.myco.com`). Reuse the
  same namespace for later exports of the same instance so Alga's idempotency
  ledger recognizes already-applied records.

## Optional exports

- `products.csv` uses `IV_Item_RecID`, `Item_ID` (SKU), `Description` (name),
  `Long_Description`, `Unit_Cost` and `Unit_Price`. Each price references its product.
- `agreements.csv` uses `AGR_Header_RecID`, `Company_RecID`, `AGR_Name`,
  `Description`, `Status`, `Date_Start`, `Date_End` and `Billing_Frequency`.
  Weekly, monthly, quarterly and yearly frequencies map to Alga's values. Other
  frequencies become monthly on the draft, with a warning. The source wording
  stays in AMP extensions.
  Rates and limits (`Rate`, `Hour_Limit`, `Dollar_Limit`) stay in AMP extensions.
  Agreements appear as drafts under **Billing → Client Contracts** with an
  inactive client assignment. Select **Resume** to review dates and add services
  before manual activation.
  A missing start date defaults to the tenant's import date or an earlier end date.
- `time_entries.csv` uses `Time_RecID`, `SR_Service_RecID`, `Member_RecID`,
  `Member_Email`, `Member_Name`, `Time_Start_UTC`, `Time_End_UTC`, `Hours_Actual`,
  `Notes` and `Billable_Flag`. Map technicians to active MSP users in Configure.
  Unmapped work is skipped. Imported time is nonbillable MSP history. Client-side
  technicians cannot see these entries or their notes.
- `attachments.csv` uses `Doc_Attach_RecID`, `SR_Service_RecID`, `File_Name` and
  `File_Size` (bytes). SQL has no access to the file store. Each readable metadata
  row creates an `attachment_unreadable` exclusion naming the ticket, file and size.
  Without metadata there is no file inventory. Transfer file contents separately.

The pull checks the SQL column names before copying. Products and agreements are
complete. Time and attachment metadata follow the selected tickets, including
board exclusions. For monetary values, supply an ISO `Currency` or configure the
tenant currency. Creating new products requires `service:create`. The import
skips unit prices even when Price Books is enabled. Download the prices in
preflight and review them separately in Price Books if available.
Invoices, agreement additions and billing assignments stay in ConnectWise.
