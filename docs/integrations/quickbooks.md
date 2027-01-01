# QuickBooks Integration (Admin Guide)

AlgaPSA reaches QuickBooks three ways. **QuickBooks Online** connects over OAuth:
AlgaPSA sends invoices to your QuickBooks company through Intuit's API and reads
back what QuickBooks records. **QuickBooks CSV** and **QuickBooks Desktop
(IIF)** need no connection at all — they produce files you import into
QuickBooks yourself. QuickBooks Online is a **Pro** feature and the panel appears
only in Pro; QuickBooks CSV and QuickBooks Desktop are available in every
edition. Each tenant connects its own QuickBooks company and keeps its own
mappings.

All three are configured at **Settings → Integrations → Accounting**. Pick a
card there to open its settings. Exports for every one run from **Billing →
Accounting Exports**.

## Choose a path

- **QuickBooks Online.** Invoices post directly to your company file. Item, tax
  code, and term pick lists load live from QuickBooks, so you choose real
  QuickBooks records instead of typing identifiers. QuickBooks can also compute
  sales tax and hand the result back to AlgaPSA.
- **QuickBooks CSV.** AlgaPSA writes a CSV compatible with QuickBooks' invoice
  import and you upload it. Nothing leaves AlgaPSA on its own, and you enter the
  QuickBooks-side identifier for each mapping by hand.
- **QuickBooks Desktop (IIF).** AlgaPSA writes an IIF file for QuickBooks
  Desktop's **File → Utilities → Import → IIF Files**. It has its own mappings
  and account settings on the QuickBooks Desktop (IIF) setup card. See
  [Configure QuickBooks Desktop (IIF)](#configure-quickbooks-desktop-iif).

You can keep CSV configured while you use QuickBooks Online. They store their
mappings separately and do not interfere. QuickBooks Desktop also stores its
mappings separately.

## Which Intuit app you connect through

AlgaPSA reaches QuickBooks through an **Intuit app**. That is a developer
registration on [developer.intuit.com](https://developer.intuit.com/), not a
setting inside QuickBooks and not something you install in AlgaPSA. The app has
a **client ID** and a **client secret**, and Intuit only lets AlgaPSA sign you
in through an app whose keys it holds. Whether you need to deal with any of
this depends on how AlgaPSA is deployed:

| You are on | Who provides the Intuit app | What you do |
| --- | --- | --- |
| **Nine Minds hosted AlgaPSA** | Nine Minds. The app is registered and maintained for every hosted tenant. | Nothing. The Intuit App card says **No credentials needed**. Click **Connect QuickBooks** and sign in. |
| **Self-hosted, deployment-wide app** | You, once, for the whole installation, via the `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET` app secrets. | Register one Intuit app, set the two secrets, restart. Every tenant then sees **No credentials needed**. |
| **Self-hosted, no app configured** | Nobody yet. | The Intuit App card shows numbered registration steps. Follow **Register your own Intuit app** below and paste the keys into the card. |
| **Any deployment, a tenant that wants its own app** | The tenant admin. | Expand **Use your own Intuit app instead (advanced)** on the card and paste the tenant's keys. A tenant-owned app always wins over a shared one. |

Only the tenant-owned path uses the client ID and client secret fields in the
AlgaPSA UI. The other two never ask for them.

Open **Settings → Integrations → Accounting → QuickBooks Online** and read the
**Intuit App** card. It always states which case you are in:

- **No credentials needed.** A shared app exists. Skip the card.
- **This tenant connects through its own Intuit app.** Keys are stored for
  this tenant; paste new values and save to rotate them.
- **No Intuit app is available yet.** Register one before you can connect.

## Connect your QuickBooks company

Once an Intuit app is in place, the **Live QuickBooks Connection** card's
**Connect QuickBooks** button is enabled.

1. Click **Connect QuickBooks**. AlgaPSA sends you to Intuit.
2. Sign in with your QuickBooks login and pick the company to authorize.
3. Intuit returns you to the settings page, which shows the connected company
   and its realm ID.

**Reconnect** repeats the flow, for example after an expired authorization.
**Disconnect** removes the stored access tokens and keeps any tenant-owned
Intuit app credentials in place.

Once a company is connected, a setup wizard walks you through matching your
AlgaPSA clients to QuickBooks customers, reviewing invoice history, and going
live.

After the initial wizard, you can continue to manage client-to-customer links
from the **Customer Mappings** panel on the settings page. Two row actions are
available for each mapped client:

- **Re-link** — retargets the mapping to a different QuickBooks customer. The
  underlying `external_entity_id` is moved to the new customer, so all future
  exports and payments flow to the correct account. An audit entry records the
  before and after customer.
- **Unlink** — removes the mapping entirely, returning the client to an
  unmapped state. Use this when a client was linked to the wrong customer and
  you need to start over rather than immediately selecting a replacement. After
  unlinking, the client surfaces in the wizard as unmatched with suggested
  candidates, ready to be re-mapped.

## Register your own Intuit app

Do this when you self-host and have not configured a deployment-wide app, or
when a tenant should connect through an Intuit app it controls. Every step
happens on the Intuit side except the last two.

1. Go to [developer.intuit.com](https://developer.intuit.com/) and sign in. The
   same Intuit account you use for QuickBooks Online works; there is no separate
   developer signup.
2. Open the **App dashboard** (under **My Hub**) and click **Create an app**.
   Choose **QuickBooks Online and Payments**, give the app any name, and select
   the **Accounting** scope. AlgaPSA requests exactly
   `com.intuit.quickbooks.accounting`; the settings page lists it under
   **Required Scopes**.
3. On the new app's page, open **Keys & credentials**. Intuit issues two
   separate sets of keys:
   - **Development** keys, which only work against Intuit sandbox companies.
   - **Production** keys, which work against real QuickBooks companies. Intuit
     shows them on the Production tab after you complete its app assessment
     questionnaire.

   Which one you need is the **Intuit Environment** setting on the Intuit App
   card, chosen per tenant: **Production** for real QuickBooks companies,
   **Sandbox** for an Intuit test company. It defaults to the deployment-wide
   `QBO_ENVIRONMENT` value (production when unset on a production build), and a
   tenant admin can change it while nothing is connected — switching
   environments requires disconnecting first, because a realm ID and its tokens
   exist only in the environment they were authorized in.

   Use the keys that match: a Development key against Production fails at
   sign-in, and a Production key against a sandbox company fails the same way.
   Because Intuit accepts only Development keys against sandbox companies, a
   tenant on **Sandbox** must connect through its own Intuit app — see below.
4. On the same **Keys & credentials** page, find **Redirect URIs** and add the
   **Redirect URI** shown on the AlgaPSA settings page. Intuit matches it
   character for character, so copy and paste rather than retyping. Save the
   Intuit page.
5. Copy the **Client ID** and **Client Secret** from that page into the
   **QuickBooks Client ID** and **QuickBooks Client Secret** fields in AlgaPSA
   and click **Save QuickBooks Credentials**. AlgaPSA stores them as the tenant
   secrets `qbo_client_id` and `qbo_client_secret` and never returns them to the
   browser, so the form shows only a masked value afterwards. To rotate a key,
   paste the new one and save.
6. Click **Connect QuickBooks** and continue with the section above.

To make the same app serve every tenant on a self-hosted deployment instead,
set it as the app-level secrets `QBO_CLIENT_ID` and `QBO_CLIENT_SECRET`
(environment variables or your secret provider's app secrets, `qbo_client_id`
and `qbo_client_secret` are accepted too) rather than pasting it into a tenant's
card. Optionally set `QBO_REDIRECT_URI` if the public callback URL differs from
`NEXT_PUBLIC_BASE_URL` plus `/api/integrations/qbo/callback`.

A shared app is registered with one set of keys, normally Production. So a
tenant that selects **Sandbox** cannot use it: AlgaPSA blocks the connection
with a message naming the Intuit app's Development keys, and that tenant has to
register its own app and save its Development keys on the card. This is how a
hosted tenant tests against an Intuit sandbox company without changing anything
for the rest of the deployment.

Save both tenant keys together. If only one of the two is stored, connecting
fails with a message that the client ID and secret were not fully configured,
and AlgaPSA does **not** fall back to the deployment's shared app. That is
deliberate: a half-configured tenant must never authorize against an Intuit app
it did not mean to use.

## Map items, tax codes, and payment terms

The mapping card appears once a company is connected, with three tabs. Each one
loads its QuickBooks side live from the connected company, so you pick from real
records:

- **Items / Services** — your AlgaPSA services and discounts to QuickBooks
  items. An exported invoice line carries the item you choose here. Multiple
  AlgaPSA services can share the same QuickBooks item — for example, several
  support-tier services can all map to a single "Managed Services" item in
  QuickBooks. Clients, invoices, payments, tax codes, and payment terms remain
  exclusive to one QuickBooks record each.
- **Tax Codes** — your AlgaPSA tax regions to QuickBooks tax codes.
- **Payment Terms** — your AlgaPSA payment terms to QuickBooks terms.

Mappings are scoped to the connected company and stored in
`tenant_external_entity_mappings`. Add, edit, and delete them from the row menu
in each tab.

When importing QuickBooks items through the reconciliation wizard's **Products &
Services** step, any QBO item that already has more than one AlgaPSA service
mapped to it is skipped with a visible reason. The skip is by design: importing
such an item would require choosing which service owns the catalog record, a
decision AlgaPSA leaves to the MSP. All other items in the same import batch
still proceed normally.

## Read the tax code list

QuickBooks tax code names alone are often ambiguous, so AlgaPSA labels each one
with its combined rate, for example `CA-Santa Clara-Santa Clara (9.125%)`. When
no rate resolves, the label falls back to the code's description.

Companies on Automated Sales Tax carry auto-generated tax codes, and Intuit
generates duplicate names on purpose: two codes can share a name while carrying
different rates. Any label that more than one code would produce gets its
QuickBooks id appended, as `· ID 42`, so the entries are always distinguishable.

AlgaPSA saves the label you picked along with the mapping. A mapping therefore
stays readable even after its code leaves the pick list, which happens when a
code is deactivated in QuickBooks or when you connect a different company.

## Let QuickBooks calculate sales tax

The **QuickBooks calculates sales tax** toggle sits on the connection card once a
company is connected. Turn it on when that QuickBooks company uses Intuit's
Automated Sales Tax. The setting is recorded per company, so connecting a
different company starts from off.

The toggle only affects invoices where AlgaPSA already delegates tax to the
accounting system — invoices for clients configured to use external tax
calculation, which AlgaPSA marks as pending external tax. For those invoices:

- AlgaPSA sends the lines without a tax total of its own and marks each line with
  its tax code, so Intuit computes the tax from the customer's address.
- Intuit's computed tax then comes back onto the AlgaPSA invoice through the
  usual tax import.
- A line for a non-taxable charge is marked `NON` explicitly. Since 2018, Intuit
  treats a line with no tax code as taxable rather than exempt, so the exemption
  has to be stated.

With the toggle off, nothing changes: AlgaPSA's own tax total stays
authoritative and is sent with the invoice.

Turning the toggle on also adds Intuit's two built-in pseudo codes to the tax
code picker. `TAX` lets Automated Sales Tax pick the rate for the line, and `NON`
marks the line as not taxable. Intuit ships exactly these two on US company files
and no others can be created, so they are the right choice when no specific
jurisdiction code applies.

## Configure QuickBooks CSV

Select **QuickBooks CSV** at **Settings → Integrations → Accounting**. Map all
four entity types before you export, because an export fails and lists what is
missing otherwise:

- **Clients** — AlgaPSA clients to QuickBooks customers.
- **Items / Services** — AlgaPSA services to QuickBooks items.
- **Tax Codes** — AlgaPSA tax regions to QuickBooks tax codes.
- **Payment Terms** — AlgaPSA payment terms to QuickBooks terms.

These mappings are stored in `tenant_external_entity_mappings` under
`integration_type = 'quickbooks_csv'`, separately from any QuickBooks Online
mappings. The external side is typed in by hand, since there is no connection to
read a catalog from.

## Configure QuickBooks Desktop (IIF)

Select **QuickBooks Desktop (IIF)** at **Settings → Integrations → Accounting**.

> **Back up your company file first.** When QuickBooks Desktop imports an IIF
> file, it adds every customer, item, account, or term name it does not
> recognise, and the import cannot be undone. Try your first import on a backup
> copy.

1. **IIF export settings.** Enter these names exactly as they appear in your
   Chart of Accounts and Item List:
   - **Accounts Receivable account**: defaults to `Accounts Receivable`.
   - **Default income account**: used for items mapped from an export prompt,
     and for any Services or Discounts mapping without its own account.
   - **Sales tax liability account**: defaults to `Sales Tax Payable`. Used
     unless a tax region's Tax Codes mapping names another account.
   - **Default sales tax item**: used for taxed invoices whose Tax Codes
     mapping does not name a sales tax item.
   - **New product item type**: the QuickBooks item type an export uses when it
     creates a new item for an AlgaPSA product. The default is **Non-inventory
     Part**: AlgaPSA stays the inventory system of record and QuickBooks only
     records the sale. If you choose **Inventory Part**, also enter the
     inventory asset and cost of goods sold accounts. AlgaPSA's stock receipts
     are not exported, so QuickBooks on-hand quantities will go negative unless
     you also enter stock there.
2. **Mappings.** All QuickBooks Desktop mappings are on the same card. Enter
   QuickBooks Desktop list names exactly as they appear in your company file:
   - **Clients**: the QuickBooks Desktop customer each client is invoiced as.
   - **Items / Services** and **Discounts**: the income account the line posts
     to, and the **Desktop item name** it uses. The item is required: every
     invoice line names a QuickBooks item, so lines carry a quantity and rate,
     reduce inventory, and appear in item reports. Several services can share
     an account or an item.
   - **Tax Codes**: each region's sales tax liability account, and optionally
     its **sales tax item or group**. Regions without an item use the default
     sales tax item.
   - **Payment Terms**: the QuickBooks Desktop terms name. Unmapped payment
     terms are left blank.

   Every client, service, product and discount on an exported invoice needs a
   mapping with an item. You don't have to set them all up in advance: the
   export prompts for anything missing (see
   [Export invoices and import tax back](#export-invoices-and-import-tax-back)).
   To map many services at once, use **Bulk map** on the Items / Services tab:
   enter the income account and the Desktop item name on each row. A row is
   saved only when both are filled.

Each invoice becomes one QuickBooks invoice. Its lines come from the mapped
items, and it carries one sales tax line for the tax AlgaPSA calculated.
QuickBooks Desktop allows one sales tax item per invoice. An invoice whose tax
regions map to different sales tax items fails to export with an error instead.
QuickBooks Desktop cannot return calculated tax to AlgaPSA. Invoices set to
external tax export without a tax line and keep their taxable flags.

## Export invoices and import tax back

Go to **Billing → Accounting Exports** to create an export batch and run it.
For QuickBooks CSV and QuickBooks Desktop, download the file from the batch
details once the batch has run.
AlgaPSA validates the batch first. A batch missing mappings
moves to `needs_attention` and lists what to map; add the mappings and run it
again.

For QuickBooks CSV and QuickBooks Desktop, a batch that stops on unmapped
clients, services, products or discounts opens a prompt instead. For QuickBooks
Desktop this includes services and discounts whose mapping has no item name
yet. You can also reopen it with **Resolve unmapped items** in the batch
details. For each entry, choose:

- **Create new**: add it to QuickBooks under the name shown, which you can edit.
  For QuickBooks Desktop, the IIF file defines the new customer (with its
  billing address, phone and email) or item (type, description, income account
  and price) before the invoices that use it. If an invoice fails to export,
  the next file that includes it defines them again. For QuickBooks CSV,
  QuickBooks adds the new name when you import the file.
- **Already in QuickBooks**: link to an existing QuickBooks entry with exactly
  that name. Nothing is written to QuickBooks for it, so its existing details
  are not overwritten.

**Save mappings and export** saves your choices as QuickBooks mappings and
runs the batch again, and later exports use those mappings without asking.
**Go to QuickBooks mappings** opens the mapping tabs instead. Saving from the
prompt requires the manage-mappings capability as well as export access.

Serial numbers are not included in QuickBooks exports.

Once an invoice exports successfully, AlgaPSA records an invoice mapping and
excludes that invoice from later exports for the same integration. You cannot
export the same invoice twice.

For QuickBooks Desktop, the downloadable IIF file, invoice mappings and new-entry
delivery markers commit together. A failed export does not mark its invoices or
new entries as exported; correct the reported error and retry the batch.
Invoices already voided are omitted. If an invoice is voided after file
preparation but before finalization, the batch fails rather than publishing
stale invoice data.

If your tenant delegates tax calculation to QuickBooks, the same screen imports
tax amounts back from QuickBooks report CSVs onto the matching invoices.

## Permissions

QuickBooks access is gated by the seeded `accounting_integrations` resource,
which splits accounting work into separate capabilities instead of a single
read/update pair. The same capability model applies to the screens in AlgaPSA
and to every QuickBooks REST endpoint under `/api/v1/integrations/quickbooks`,
so an API key acting as a user can call exactly the endpoints that user could
use in the UI.

| Capability | What it allows | Default roles |
| --- | --- | --- |
| `accounting_integrations:catalog_read` | View connection status, sync health (including the errored-operation count), mappings, and remote QuickBooks catalogs (customers, accounts, items, tax codes, terms). | Admin, Finance |
| `accounting_integrations:connections_manage` | Save Intuit app credentials, connect or disconnect a company, choose the default company, change the Automated Sales Tax toggle, and manage health and diagnostics settings. | Admin |
| `accounting_integrations:mappings_manage` | Create, edit, and delete mappings. | Admin, Finance |
| `accounting_integrations:exports_execute` | Create and run exports and sync cycles, import QuickBooks tax amounts, and open the errored operations list. | Admin, Finance |
| `accounting_integrations:remote_mutate` | Perform destructive or money-moving operations in the connected QuickBooks company. | Admin |

Holding `catalog_read` alone does not allow disconnecting the company. Custom
roles need each capability explicitly.

The errored operations list behind the sync health panel's **Errored ops**
count (`getErroredSyncOperations`, used by the QuickBooks and Xero panels)
requires `exports_execute`, checked before any database read. Its rows carry
invoice and vendor bill numbers, raw provider error text, and operation and
export batch IDs, which is export data rather than catalog data. A role with
`catalog_read` but not `exports_execute` still sees the health card and the
errored count as plain text, but the count is not clickable and the list is
not loaded. Granting `exports_execute` restores the list, and also lets the
role run exports. A REST call without the required
capability returns `403` with a message of the form
`Permission denied: Cannot <capability> accounting integrations`. Earlier
releases checked an unseeded `quickbooks` resource on the REST endpoints, which
denied every call even for Admin and Finance; integrations that worked around
that by granting a custom `quickbooks` permission should switch to the
`accounting_integrations` capabilities above.

## Related topics

- [QuickBooks Integrations – Technical Overview](./quickbooks-technical.md) —
  where the adapters, services, and export pipeline live in the codebase.
- [AlgaPSA Accounting Integrations & Mapping Guide](../accounting-integration-overview.md) —
  the mapping and export architecture shared by every accounting adapter.
- [Tax Calculation and Allocation](../billing/tax/tax_calculation_allocation.md) —
  how AlgaPSA computes tax when it is not delegating to QuickBooks.
