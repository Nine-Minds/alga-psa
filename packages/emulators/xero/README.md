# Xero emulator

## Revocation

The vendor surface accepts `POST /connect/revocation` with HTTP Basic client
authentication and a form-encoded `token` refresh token. Confidential clients
provide their secret; PKCE clients use `client_id:`. Successful revocation has
HTTP 200 and an empty body, following [Xero's token documentation](https://developer.xero.com/documentation/guides/oauth2/token-types).

Revocation clears the application's connected organisations and its refresh
credentials, including rotated credentials. The emulator models one resource
owner per application; it does not distinguish multiple Xero users authorizing
the same client. Access credentials are invalidated immediately. This is a
local deterministic model, not evidence of Xero's access-JWT propagation timing.

Repeated, unknown, and another client's tokens return 200 without changing
unrelated credentials. This follows [RFC 7009 section 2.2](https://www.rfc-editor.org/rfc/rfc7009.html#section-2.2);
these edge responses have not been verified against a live Xero sandbox.
Invalid client authentication returns 401 before token lookup. Direct access-token
revocation is not modeled; callers must send their refresh token.

Alga has two endpoint settings for this same route: `XERO_OAUTH_REVOKE_URL`
for denied OAuth callback cleanup, and `XERO_REVOCATION_URL` for the Xero client
service endpoint resolver. Both must point at the emulator's `/connect/revocation`.

Native behavioral tests are in `tests/tokenLifecycle.test.ts`; they exercise the
actual HTTP surface, refresh rejection, connection removal, repeat/unknown
requests, and client isolation. Existing token and accounting smoke tests run
alongside them.

`tests/accountingCleanup.test.ts` additionally invokes Alga's real
`revokeAccountingOAuthGrant` over HTTP, with request-journal assertions and a
guard against external destinations. It verifies credential rejection and
connection removal, plus best-effort failure handling that preserves the grant.
Auth/state/logger dependencies are isolated; this is native consumer coverage,
not the full OAuth callback, disconnect UI, or a running-worker journey. See the
[suite parity inventory](../PROTOCOL_PARITY.md) for remaining gaps.

# Adjustment accounting

`PUT /CreditNotes`, `PUT /Payments`, credit note allocation create and delete,
the matching reads (including `where=CreditNoteNumber=="…"` and
`where=Reference=="…"`), `GET /Organisation`, `GET /Accounts/{id}`, computed
`AmountDue`/`RemainingCredit`, and scope refusal on those writes. Fixtures can
make outside edits and arm a lost response (`arm-lost-response`).

# Documented behaviour

Each row is pinned by a test that names its page. Paths are under
`https://developer.xero.com/documentation/`. Nothing here was compared with a real Xero organisation.

| Area | What the emulator does | Page |
| --- | --- | --- |
| Invoice lists | An unpaged list has a contact summary and no lines. Lines come with a single read, `page` or `Statuses`. `where`, `IDs`, `InvoiceNumbers`, `ContactIDs`, `Statuses`, `SearchTerm`, `summaryOnly`, paging and `If-Modified-Since` combine. | [invoices](https://developer.xero.com/documentation/api/accounting/invoices#get-invoices) |
| Paging and order | `pagination` object; `pageSize` 100 by default, clamped to 1–1000; ordered by `UpdatedDateUTC` then ID unless `order` says otherwise. | [requests and responses](https://developer.xero.com/documentation/api/accounting/requests-and-responses) |
| `If-Modified-Since` | Accurate to the second; zone-less timestamps are UTC; 304 when nothing changed. | [filtering](https://developer.xero.com/documentation/best-practices/api-call-efficiencies/filtering) |
| Dates | `/Date(ms+0000)/` with `DateString`, `DueDateString` and `UpdatedDateUTCString`. | [requests and responses](https://developer.xero.com/documentation/api/accounting/requests-and-responses) |
| `Idempotency-Key` | On POST and PUT (ignored on DELETE). Keys belong to the app; the response, errors included, is replayed for six minutes; a different body, method or URL, or a key over 128 characters, is a 400. | [idempotency](https://developer.xero.com/documentation/guides/idempotent-requests/idempotency) |
| Statuses | Create as DRAFT, SUBMITTED or AUTHORISED; documented transitions only; paid and part-paid invoices take only the listed fields. | [invoices](https://developer.xero.com/documentation/api/accounting/invoices) |
| Updates | Omitted invoice fields are kept, and all lines when `LineItems` is not sent. Sent lines match by `LineItemID`; lines without an ID are new; lines left out are deleted. Fields omitted *within* a sent line are not covered: see below. | [invoices](https://developer.xero.com/documentation/api/accounting/invoices) |
| Request forms | PUT creates only (invoices and contacts); POST to `/Invoices/{id or number}` and `/Contacts/{id}`; a bare single object. | [invoices](https://developer.xero.com/documentation/api/accounting/invoices), [contacts](https://developer.xero.com/documentation/api/accounting/contacts) |
| Validation | `Type`, `Contact` and a line to create; number and reference 255, description 1–4000 characters; one invalid item refuses the batch unless `summarizeErrors=false`, and a refused batch saves nothing; 10MB request limit. | [invoices](https://developer.xero.com/documentation/api/accounting/invoices), [limits](https://developer.xero.com/documentation/guides/oauth2/limits) |
| Amounts | `UnitAmount` to two decimals unless `unitdp=4`; line totals include `DiscountRate`/`DiscountAmount` (ACCREC only). | [rounding](https://developer.xero.com/documentation/guides/how-to-guides/rounding-in-xero), [invoices](https://developer.xero.com/documentation/api/accounting/invoices) |
| Tax | An omitted `TaxType` takes the account's default (`set-account-tax-type`; NONE until set). Tax is rounded per line; inclusive net is `round(line / (1 + rate), 2)`. AVALARA is refused. | [tax](https://developer.xero.com/documentation/guides/how-to-guides/tax-in-xero), [types](https://developer.xero.com/documentation/api/accounting/types), [tax rates](https://developer.xero.com/documentation/api/accounting/taxrates) |
| Invoice fields | `AmountDue`, `AmountPaid`, `AmountCredited`, `CurrencyCode`, GUID identifiers, no `NetAmount`. | [invoices](https://developer.xero.com/documentation/api/accounting/invoices) |
| Payments, credit notes | Full records and allocations; a fully paid invoice becomes PAID. The currency is on `Invoice.CurrencyCode`, not the payment. | [payments](https://developer.xero.com/documentation/api/accounting/payments), [credit notes](https://developer.xero.com/documentation/api/accounting/creditnotes) |
| Contacts | `Name`, `EmailAddress` and `AccountNumber` filters ignore case and accents; updates keep omitted fields; PUT refuses an existing `Name` or `ContactNumber`; names up to 255; `includeArchived`. | [contacts](https://developer.xero.com/documentation/api/accounting/contacts) |
| `where` | `=`, `==`, `!=`, comparisons, `AND`/`&&`, `OR`/`\|\|`, brackets, `StartsWith`/`EndsWith`/`Contains`, `DateTime()`, `guid()`. | [filtering](https://developer.xero.com/documentation/best-practices/api-call-efficiencies/filtering) |
| Rate limits | Per tenant 5 in progress, 60 a minute, 5,000 a day; per app 10,000 a minute; remaining-limit headers; 429 with `X-Rate-Limit-Problem`, and `Retry-After` for the timed limits. | [limits](https://developer.xero.com/documentation/guides/oauth2/limits) |
| OAuth | A code lasts five minutes. Connections carry `authEventId` and dates, filter by `authEventId`, and can be deleted. | [auth flow](https://developer.xero.com/documentation/guides/oauth2/auth-flow), [identity OpenAPI](https://raw.githubusercontent.com/XeroAPI/Xero-OpenAPI/master/xero-identity.yaml) |

## Test controls

`set-rate-limits` (including `responseDelayMs`, to overlap calls) and
`reset-rate-limits`; `set-not-modified-response` (304 or an empty 200);
`set-account-tax-type`; `arm-lost-response` for POST, PUT and DELETE. Suites
that make more than 60 calls a minute for one tenant must raise the limit.
Seeders can still place an invoice in any status.

# Differences fixed

Before this work the emulator: returned lines on unpaged lists; had no
pagination, `pageSize` or `order`; compared `If-Modified-Since` in milliseconds
and never answered 304; wrote ISO dates; applied `Idempotency-Key` to adjustment
writes only, cut keys to their last 128 characters (with the tenant prefixed),
and so never refused a long key; accepted any status change; wiped lines when an
update omitted them; upserted on PUT and had no `PUT /Contacts`; lacked most
filters, lookup by number, POST to one record and bare bodies; skipped required
fields and length limits; ignored `unitdp` and discounts; defaulted tax to NONE
and invented a 7% AVALARA calculation; omitted the amount and currency fields,
returned non-GUID ids and an extra `NetAmount`; matched contact names by exact
case and always listed archived contacts; understood a small `where` subset; had
no rate limits; never expired authorization codes and could not delete a
connection. Payments and credit notes were added by the adjustment work above.

# Not checked against a real Xero organisation

Taken from Xero's documentation and OpenAPI files, or assumed:

- A duplicate receivable `CreditNoteNumber` on PUT is refused, including after a void.
- A payment or allocation above the remaining amount is refused atomically.
- Whether a deleted allocation disappears from the note's `Allocations` or stays
  listed with `IsDeleted: true`. The emulator drops it by default and keeps it
  after `keep-deleted-allocations`; the provider and change poller ignore it
  either way.
- A credit note refund payment names the note under `Invoice` on read.
- `where` filtering on `Reference` and `CreditNoteNumber`.
- The note's `UpdatedDateUTC` moves when it is paid, allocated or unallocated.
- Insufficient scope answers 401.
- A deleted payment stays readable by `GET /Payments/{id}` with its amount,
  account and invoice. Manual repayment evidence depends on this.
- Removing a paid invoice's only payment returns it to `AUTHORISED` with the
  full `AmountDue`.
- A `Reference` typed when a person records a payment in Xero is the API's
  `Payment.Reference`.
- Whether bank reconciliation moves a payment's `UpdatedDateUTC`, which would
  send a closed repayment exception back to review.
- Deleting reconciled or batch payments is not refused here.
- Period locks, rounding on non-base currencies, exchange rates and
  region-specific tax behaviour are not modelled.
- All error messages other than the two idempotency ones are the emulator's own.
- `X-Rate-Limit-Problem` values, that refused calls count nothing, and that a
  limit window starts with its first call.
- On an unpaid invoice, a line sent with only some of its fields replaces the
  stored line: omitted quantity, price, account and tax are not carried over
  (`Quantity` becomes 1 and the amount 0). On a paid or part-paid invoice the
  omitted fields are kept, since only descriptive ones may change there.
- An unknown `InvoiceID` in a batch answers 404 for the whole request, also with
  `summarizeErrors=false`.
- A change made in the same second as `If-Modified-Since` is returned.
- Every amount is rounded to two decimals, zero-decimal currencies included.
- Not modelled: `RoundingAmount`/`EnteredTotal`, access-token JWT claims
  (`authentication_event_id`), 503 responses, and scope checks on invoice and
  contact writes.

## Questions for the real-Xero review

1. Is a DRAFT numbered when created, or only when approved? (Emulator: when created.)
2. Does POST with an existing `InvoiceNumber` and no `InvoiceID` update that
   invoice, and what if it is paid, voided or deleted? What is the duplicate
   error on PUT, and can voided or deleted numbers be reused?
3. Does automatic numbering skip a number already taken? (Emulator: no.)
4. Is a change in the same second as `If-Modified-Since` returned?
5. Are `Reference` and `InvoiceNumber` filters case-sensitive? How are quotes
   escaped? Is an unpaged `where` result capped below the documented 100,000
   refusal threshold?
6. What are the exact errors for illegal transitions, unknown `LineItemID`,
   unknown `ContactID`, bad account or tax codes, and a line-total mismatch?
7. Does a missing scope return 401 or 403? What does a disconnected tenant return?
8. What happens when AVALARA is sent, and how do US automatic-sales-tax
   organisations behave?
9. Is the tenant part of "a different request" for an `Idempotency-Key`?
10. What does `TaxAmount` do with `TaxType` NONE? The rounding guide says it
    "cannot be greater than the UnitAmount": is that refused, and for what quantity?
11. What are the exact `X-Rate-Limit-Problem` values, and does a refused call
    count? When does a window start?
12. Does POST `/Contacts` without a `ContactID` match an existing contact by name?
    Does PUT's duplicate-name check ignore case and accents?
13. The contacts page says names do not support angle brackets, leading or
    trailing white space or repeating spaces. Are they refused or changed?
    (Emulator: accepted as sent.)
14. Can an invoice be AUTHORISED with lines that have no account code?
15. With `summarizeErrors` on, is a valid item in a refused batch saved?
    (Emulator: no.)
16. Do `where` and `IDs` contact requests hide archived contacts without
    `includeArchived`? (Emulator: no.)
17. Do unpaged credit note lists include line items? (Emulator: yes.)
18. On an unpaid invoice, are fields omitted from a line sent with its
    `LineItemID` kept or reset? (Emulator: reset.)
19. How is an unknown `InvoiceID` in a batch reported, with and without
    `summarizeErrors=false`? (Emulator: 404 for the request, nothing saved.)
