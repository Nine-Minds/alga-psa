# Salesbuildr emulator (`@alga-psa/emulator-salesbuildr`)

The part of Salesbuildr's public API that AlgaPSA pushes to, on port **4140**
under `/public-api`: companies, contacts, products (single and batch),
inventory and categories. Modeled from the published OpenAPI document; nothing
was captured from a live account. What is documented and what is a choice made here
is in [../PROTOCOL_PARITY.md](../PROTOCOL_PARITY.md#salesbuildr).

| | |
| --- | --- |
| API key | `algasim-salesbuildr-key`, in the `api-key` header |
| Base URL | `http://localhost:4140` (AlgaPSA appends `/public-api`) |

Set `SALESBUILDR_API_BASE_URL=http://localhost:4140` on the web app **and** the
Temporal worker, then connect with any `https://<name>.salesbuildr.com` address.

It starts with two companies that carry Autotask identifiers, a contact, a product
and three categories. The `salesbuildr-first-connection` scenario sets up an account
with one match of every kind.

```bash
algasim state  salesbuildr companies
algasim state  salesbuildr requests
algasim seed   salesbuildr company -p '{"name":"Acme","externalIdentifiers":{"autotask":"42"}}'
algasim action salesbuildr configure -p '{"requestsPerWindow":50,"maxPageSize":10}'
```

Controls: `configure` (key, rate limit, page size, and the two response shapes the
document leaves open), `clear-records`, `patch-record`, `remove-record`,
`clear-requests`, and seeders for `company`, `contact`, `product` and `category`.

Faults: `rate-limit` (a 429 with `Retry-After`), `operation-fault` (any operation, a
trailing-`*` prefix or `*`), and `lost-response`, which performs the write and then
drops the connection.

## Adding to it

Other resources (opportunities, quotes, sync state, webhooks) each need a
collection in `src/core.ts` and routes in `src/wire.ts`. An operation that is not
modeled answers 501.
