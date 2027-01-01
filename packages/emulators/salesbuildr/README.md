# Salesbuildr emulator (`@alga-psa/emulator-salesbuildr`)

The part of Salesbuildr's public API that AlgaPSA uses, on port **4150** under
`/public-api`: companies, contacts, products (single and batch), inventory,
categories, opportunities, approved quotes and sync state, plus the webhooks
Salesbuildr sends. Modeled from the published OpenAPI document; nothing
was captured from a live account. What is documented and what is a choice made here
is in [../PROTOCOL_PARITY.md](../PROTOCOL_PARITY.md#salesbuildr).

| | |
| --- | --- |
| API key | `algasim-salesbuildr-key`, in the `api-key` header |
| Base URL | `http://localhost:4150` (AlgaPSA appends `/public-api`) |

Set `SALESBUILDR_API_BASE_URL=http://localhost:4150` on the web app **and** the
Temporal worker, then connect with any `https://<name>.salesbuildr.com` address.

It starts with two companies that carry Autotask identifiers, a contact, a product,
three categories and three opportunity stages. Two scenarios set up more:
`salesbuildr-first-connection` has one match of every kind, and
`salesbuildr-ordered-quote` has two opportunities and a quote ready to be ordered.

```bash
algasim state  salesbuildr companies
algasim state  salesbuildr requests
algasim seed   salesbuildr company -p '{"name":"Acme","externalIdentifiers":{"autotask":"42"}}'
algasim action salesbuildr configure -p '{"requestsPerWindow":50,"maxPageSize":10}'
```

Controls: `configure` (key, rate limit, page size, and the behaviours the document
leaves open), `clear-records`, `patch-record`, `remove-record`, `clear-requests`,
and seeders for `company`, `contact`, `product`, `category`, `opportunity`,
`pipeline-stage` and `quote`.

Faults: `rate-limit` (a 429 with `Retry-After`), `operation-fault` (any operation, a
trailing-`*` prefix or `*`), and `lost-response`, which performs the write and then
drops the connection. `drop-deliveries` loses the next webhooks for good.

## Orders and webhooks

Salesbuildr has no API for webhook endpoints, so `set-webhook` stands in for
Settings → Webhooks. Use the address and the header value that AlgaPSA shows:

```bash
algasim scenario run salesbuildr-ordered-quote
algasim action salesbuildr set-webhook -p '{"url":"<AlgaPSA address>/api/webhooks/salesbuildr?tenant=<tenant id>","headers":{"X-Alga-Webhook-Secret":"<secret>"}}'
algasim action salesbuildr order-quote -p '{"id":"quo-tea-party","approverName":"Mad Hatter"}'
algasim state  salesbuildr deliveries
algasim state  salesbuildr sync-states
```

`patch-record` changes a record the way a person in Salesbuildr would and sends the
matching event; `statusId` closes or reopens an opportunity. Writes through the API
to an opportunity send events too, so a consumer has to recognise its own changes.
`redeliver` repeats an event with the same `eventId`. A delivery that is not answered
with 2xx is repeated after 2, 4 and 8 seconds of virtual time.

## Adding to it

A new resource needs a collection in `src/core.ts`, routes in `src/wire.ts` and its
response shape in `src/present.ts`. An operation that is not modeled answers 501;
that includes listing, creating and editing quotes, and opportunity notes.
