# Avalara AvaTax emulator (`@alga-psa/emulator-avalara`)

The part of AvaTax REST v2 that invoicing needs, on port **4160** under `/api/v2`:
ping, companies, tax codes, entity use codes, address validation and transactions.
Modeled from Avalara's documentation; nothing was captured from a live account. What
is documented and what is a choice made here is in
[../PROTOCOL_PARITY.md](../PROTOCOL_PARITY.md#avalara-avatax).

**The rates are made up.** Use this to test the integration's behaviour, never to
check an amount of tax. That needs an Avalara sandbox account.

| | |
| --- | --- |
| Account ID | `2000000001` |
| License key | `algasim-avalara-key` |
| Company code | `DEFAULT` |
| Base URL | `http://localhost:4160` (the client appends `/api/v2`) |

The emulator is opt-in: set `ALGASIM_OPT_IN=avalara` when you run the suite. Set
`AVATAX_API_BASE_URL=http://localhost:4160` for the client in `ee/packages/avalara`.

It starts with one company that collects in Washington DC (6%) and Washington state
(9% over three jurisdictions). Any other region calculates 0, as AvaTax does where a
company is not set up to collect.

```bash
algasim state  avalara transactions
algasim state  avalara requests
algasim seed   avalara rate -p '{"region":"TX","jurisdictions":[{"jurisType":"State","jurisCode":"48","jurisName":"TEXAS","rate":0.0625}]}'
algasim seed   avalara tax-code -p '{"taxCode":"SUPPORT","description":"Managed support"}'
algasim action avalara lock-transaction -p '{"companyCode":"DEFAULT","code":"INV-1"}'
```

`rate` takes an `effectiveDate`, so a credit memo can be checked against the rate of
its invoice, and `nontaxableTaxCodes`. `lock-transaction` stands in for Avalara filing
a return.

Faults: `operation-fault` (any operation, a trailing-`*` prefix or `*`, with a status
and an AvaTax error code) and `lost-response`, which performs the write and then drops
the connection.

## Adding to it

Tax arithmetic is in `src/calculate.ts`, documents and lists in `src/core.ts`, routes
in `src/wire.ts` and controls in `src/register.ts`. An operation that is not modeled
answers 501, so that a client cannot mistake it for a missing record.
