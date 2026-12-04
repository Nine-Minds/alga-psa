# PRD — Product labels

- Slug: `product-labels`
- Date: `2026-12-03`
- Status: Implemented
- Ticket: `alga-2026-0003522` (FTS Technology Group)

## Summary

Catalog products get printable identity labels: the product name, a scannable code of the **internal SKU**
(never the manufacturer UPC), the SKU in text, a quantity per product, batch printing from the catalog, from
Stock, at receiving, and from a sales order or transfer. Three templates ship on two sizes — the 4 × 2 in label
with both codes that matches the existing AlgaPSA label family, and a barcode and a QR label on the
2.125 × 1 in (54 × 25.4 mm) DYMO 1976411 durable poly stock the requester standardised on — and a tenant clones
any of them in the existing designer for other sizes and fields. Output is PDF through the browser print dialog,
so DYMO, Zebra and Brother printers all work from the same file.

## Problem

Nothing in the product catalog prints. A product carries a `sku`, a manufacturer `barcode`, a manufacturer,
a vendor, a category and a unit of measure, and inventory tracks it per stock location — but a warehouse shelf,
a parts bin and a box on a receiving bench have no label to put on them. FTS Technology Group prints theirs from
a separate tool today and types the SKU in by hand.

Meanwhile the label pipeline already exists and already prints five classes (ticket work tag, asset identity,
stock unit, staging box, RMA tag) through one generic `work-tag` document type, one renderer and one print
dialog. Product labels are a sixth class, not a second pipeline.

## Goals

- A `product-identity` label class with its own provider, standard templates and designer entry, printed through
  the existing composition root, renderer, batch layer and print dialog.
- The internal SKU is the identity: it is the label's `identifier`, its Code 128 value and the only alternative
  a QR may encode. The manufacturer barcode is carried alongside for a template that wants the vendor code, never
  as the identity.
- A canonical link for a product, so a scanned product label opens the product like any other record link.
- Quantities: one number for everything, overridable per product, prefilled from stock on hand on the Stock
  screen and from the received quantity at receiving.
- Jobs larger than the 200-label request cap print as consecutive batches rather than being refused.
- Opt-in fields a tenant can turn on without drawing a node: price, storage location, and a "For" line naming
  the client and order (or the destination of a transfer).
- Every product without a usable SKU is named in the existing per-record failure list, with the template that
  can still print it.

## Non-goals

- In-dialog visual preview. The PDF opens before printing and the designer previews templates.
- Bin / shelf locations for stock. The field is named "storage location" so a bin can be appended later.
- Shipping labels with addresses. That is its own label class on the sales order and transfer; a follow-up.
- Direct printer protocols (ZPL, DYMO SDK). Output stays PDF.
- Auto-selecting a template from data. The user picks, with the tenant default per class.
- Backfill or migration of any kind. Nothing is written by a print.

## Users and Primary Flows

1. **Warehouse lead labels the shelves.** Billing → Products, ticks eight products, **Print labels**. The dialog
   offers the tenant's product templates, one label each by default; they set 1 and print. Eight 4 × 2 in labels
   open as one PDF.
2. **FTS prints its own label.** They made the 2.125 × 1 in barcode template the tenant default for the class
   in the designer. The same action now prints exactly their layout: one line of product name, centred Code 128
   of the SKU, the SKU beneath.
3. **Receiving.** A PO line for 12 access points is received into Main Warehouse. The receive dialog answers
   "Received 12 × UniFi 6 Pro. Print labels for it?" with the quantity and the location already filled in. A
   serialized line additionally offers the existing per-unit stock-unit labels, one per serial.
4. **Stock replenishment.** Stock Overview, select the low products, **Print labels**; each row's quantity starts
   at its on-hand count, and any row can be edited before printing.
5. **Picking for a client.** A sales order line offers **Print label** with the ordered quantity; a tenant
   template that shows the "For" line prints "For Emerald City Dental · SO-00042". A transfer does the same with
   its destination: "For Van 3" (the context resolves the bare phrase; the renderer owns the "For" prefix).
6. **Scanning one.** A phone scans a product label's QR. The mobile scanner recognises the record link and opens
   `/msp/inventory/stock?productId=…` on the connected server, which opens that product's stock levels. A product
   that does not track stock has no row on that screen, so it says so instead of landing on a grid that does
   nothing: "That product does not track stock … turn on inventory tracking for it in Billing → Products."
7. **A product with no SKU.** The batch is refused as a whole, every unprintable product is named, and the QR
   template is offered as the way to print them.

## UX / UI Notes

### Print dialog (`packages/ui/src/components/labels/LabelPrintDialog.tsx`)

- Title "Print product labels". **Labels per product** (same for all) plus **Or set a quantity per product** —
  one row per selected product, named "{product} — {SKU}", each with its own number input. Editing the
  same-for-all count replaces every row override, so the field always means what it says.
- Over 200 labels: a notice, not a refusal — "{{total}} labels print as {{batches}} batches of at most {{max}},
  one PDF each, in order." The submit button stays enabled. Every other class keeps the hard cap it had.
- Over 1 000 labels (five batches) the notice carries a tick box, "Yes, print all {{total}} labels", and the
  submit button waits for it: selecting every product with on-hand quantities prefilled can reach thousands of
  labels, i.e. a PDF and a print dialog per batch, and that is worth one deliberate click.
- The asset-only "copies per asset" field is now the same mechanism, unchanged in behaviour and copy.

### Entry points

| Screen | Action |
| --- | --- |
| `ProductsManager` (Billing → Products) | row menu **Print label**, bulk bar **Print labels** |
| `StockOverview` | row **Print label**, selection column + bulk bar, drill-in **Print label**; quantities prefilled from on hand; reads `?productId=` |
| `PurchaseOrdersManager` receive dialog | offered after a successful receipt, quantity + location prefilled; serialized lines also offer `stock-unit-identity` |
| `SalesOrderDetail` | per-line **Print label**, passes `salesOrderId` |
| `TransfersManager` | row **Print labels**, loads the transfer's lines, passes `transferId` |

### Designer (`DocumentTemplateEditor`)

Class name "Product label"; the new hideable fields appear as tick boxes (Price, Storage location, For
(client / order), Manufacturer barcode, Vendor, Product category, Unit of measure). The preview sample is now
class-aware, so a product template previews a product rather than a ticket tag.

## Shipped templates

| Code | Size | Content |
| --- | --- | --- |
| `standard-product-label` | 4 × 2 in | logo, name, QR of the record URL, full-width Code 128 of the SKU, SKU text — the class default |
| `standard-product-label-code128` | 2.125 × 1 in | name (up to two lines), centred 48 mm Code 128 of the SKU, SKU text. No QR, no logo — the ticket's label |
| `standard-product-label-qr` | 2.125 × 1 in | 18 mm QR of the record URL beside the name (up to three lines) and the SKU |

All three carry the three opt-in lines but ship them in `labelSettings.hiddenFields`, so turning one on is a
tick box in a clone rather than a node to draw. Every template keeps the shared `marginMm: 3`, which leaves
48 × 19.4 mm printable on the small stock.

### Sheet presets

The Letter 2 × 5 and A4 2 × 7 grids hold 4 × 2 in cells, so they fit the default product label and refuse the
two small ones with `template-size-mismatch`, which the dialog already answers by pointing at "Match template
size". No common Avery or A4 stock matches 2.125 × 1 in closely enough to be worth a preset — it is a DYMO
roll — so it prints one per label. No new presets were added.

## Code content and the QR rule

A QR on a label could only ever encode the canonical record URL. A warehouse scanner that looks a product up by
SKU is the point of a product code, so the rule is relaxed for `product-identity` only: a QR may carry the
record URL **or** the product's own SKU.

The renderer checks the CONTENT, not the expression: every `qr` node's value is resolved and must come out as
the label's `url` (or, on a product label, `product.sku`); anything else fails that record. Checking the
expression instead would refuse templates the visual designer itself writes — it exports a barcode Value of
`{{label.recordUrl}}` as a path, not as a binding — so every tenant work-tag template whose QR had ever been
touched in the designer would stop printing. An empty code is left to the barcode prepass, which already names
it. `assertCanonicalLabelUrl` still runs for every label of every class, so the URL itself can never acquire a
token or a fragment, and a literal (a hand-typed string, a token) is refused on every class.

## Authorization

- The provider gates on `service:read` **OR** `inventory:read` (the two screens a product label prints from),
  the same dual grant the RMA tag uses, before any data is read. A missing product, a `service` row that is not
  a product, another tenant's product and a caller with neither grant are the same `null`.
- The opt-in PRICE line needs `service:read` on its own. That grant is the commercial one — migration
  20261113140000 withholds it from commercial-blind roles — so a warehouse role holding only `inventory:read`
  prints the label with no price on it.
- The print context (storage location, "For" line) gates on `inventory:read` alone: a billing caller with only
  `service:read` prints the label without those lines rather than being refused.
- `GET /api/labels/templates?labelClass=product-identity` uses `service` with `inventory` as the alternate.
- Printing is read-only throughout: no row is written, no event published, nothing recorded.

## Data

Read-only, from existing columns. No migration.

- `service_catalog` where `item_kind = 'product'`: `service_name`, `sku`, `barcode`, `manufacturer`, `vendor`,
  `product_category`, `unit_of_measure`, `default_rate`.
- `service_prices`: the row every other catalog reader calls the price — the primary currency (lowest
  `display_order`, then the first currency) and, inside it, the NEWEST row already in effect — via a
  `DISTINCT ON` lateral, so a multi-currency or effective-dated product neither fans out nor prints a
  superseded rate. A price with no currency is not printed: a bare number on a label says nothing.
- `default_billing_settings.default_currency_code`, read only when a product has no price row of its own.
- `product_inventory_settings.default_location_id` and `stock_locations.name` for the storage location.
- `sales_orders` + `clients`, or `stock_transfers` + `stock_locations`, for the "For" line.

## Record link

`product` → `/msp/inventory/stock?productId={id}`. A catalog product has no detail page (it is edited in a
dialog), so the canonical link opens it in Stock Overview, which now reads `?productId=` and opens that
product's stock-levels drill-in. `recordLinks.ts` is copied byte-identical to `ee/mobile/src/urls/recordLinks.ts`
as before, and the mobile scanner's default branch opens the rebuilt URL on the connected server (no new mobile
screen).

## Risks and mitigations

- **A SKU too long for the bars.** 11 modules per character + 55 at the 0.25 mm minimum module: 95 mm holds ~29
  characters, the 48 mm bars on the small label ~12 (more when the SKU ends in digits, which Code 128 packs two
  to a symbol: `FTS-00064` needs 143 of the 192 modules the small label has). A longer SKU fails per record with
  `standard-product-label-qr` suggested, which prints any SKU.
- **A product with no SKU.** Same path: named in the failure list with the QR template suggested. The QR label
  still prints it, keyed on the record link.
- **A quantity larger than one request.** The dialog batches at whole-record boundaries; only a single product
  whose own quantity exceeds 200 is split, because nothing else can print it.
- **Opt-in lines overflowing a clone.** The lines are capped with `maxHeight` like every other label line, so a
  template with all three turned on clips rather than spilling off the label, and the designer previews it.
