# Xero revocation coverage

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
`AmountDue`/`RemainingCredit`, `Idempotency-Key` replay for six minutes, and
scope refusal on those writes. Fixtures can make outside edits and arm a lost
response (`arm-lost-response`).

## Not checked against a real Xero organisation

Taken from Xero's documentation and OpenAPI file, or assumed:

- A duplicate receivable `CreditNoteNumber` on PUT is refused, including after a void.
- A payment or allocation above the remaining amount is refused atomically.
- Behaviour of two concurrent requests with one `Idempotency-Key` (here they
  serialize), whether errors are replayed, and the refusal of a reused key with
  a different body.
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
