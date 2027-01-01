# Refuse an invoice when the default tax rate it needs has expired

Ticket: alga-2027-0003959. Follow-up to PR #5268. Status: design, no application code written yet.
Line numbers refer to `main` at `13fa14f6a0`, which contains #5268. The card branch does not contain #5268 yet, so merge `main` before implementing.

"Observed" below means it was run on that revision against a throwaway Postgres, one fresh tenant per case. "Read" means it comes from reading the code only.

## 1. Summary

- **Cause:** the tax engine returns $0 as a normal result when a taxable line has no region and the default rate cannot be used (`shared/billingClients/taxEngine.ts:701-729`). #5268 made callers refuse *unresolved* results, but this one is reported as resolved.
- **Fix:** report it as unresolved and name the rate. Callers that save invoices already refuse unresolved tax, roll back and show the reason.
- **Recurring invoices have the opposite fault.** They never save this silent $0. They refuse too much: a client with no tax setup, or an exempt client with no default rate, cannot be billed at all (`invoiceGeneration.ts:3689-3692`).
- **Size:** two shared tax files, one gate in recurring generation, error text and 12 locale files. No migration.
- **Count:** 0 tenants on this card's dev database. Production has not been counted; the query is in section 7.

## 2. What happens today

The "default rate" is the client's own default (`client_tax_rates`, `is_default`, no location). If there is none, it is the tenant's (`tenant_settings.default_tax_rate_id`). If that is not set either, it is the oldest usable rate.

### One-off invoices, taxable line with no region (observed)

Every client has no region. The line is $100.00. "REST" is `POST /api/v1/invoices`. "Quote" is the check that decides whether a quote may become an invoice (`resolveQuoteConversionTax`), run with a region-less quote line.

| Case | REST create | Quote conversion check |
| --- | --- | --- |
| Client default expired or inactive | Refused, `NO_TAX_RATE`; names the region, not the rate | **Passes with $0** |
| Same, but the region has a newer active 10% rate | Saved, $10.00 tax | **Passes with $0** |
| Tenant default expired or inactive; client has a tax settings row but no default of its own | **Saved with $0** | **Passes with $0** |
| Same, but the client has no tax settings row | Refused, `INVALID_DEFAULT_TAX_RATE`; does not name the rate | Refused, same |
| No default set, and the only rate has expired | **Saved with $0** | **Passes with $0** |
| Tenant default is valid; client has a settings row but no default of its own | **Saved with $0** | **Passes with $0** |
| No rates at all | Saved with $0, correct | Passes with $0, correct |
| Exempt or reverse-charge client | Saved with $0, correct | Passes with $0, correct |

A settings row without a default comes about when a client is set up before the tenant has any usable rate: `initializeClientDefaultTax` writes the row and skips the default.

### Where a region-less taxable line comes from

The manual invoice screen cannot create one. It refuses a charge with no service (`invoiceService.ts:1208`, observed), and a service with a tax rate always supplies that rate's region. The lines come from:

- REST create: `is_taxable` defaults to true in the database and `tax_region` is optional (`InvoiceService.ts:3335`; observed).
- Quote conversion, which copies the quote's tax and does not call `calculateAndDistributeTax` (`quoteConversionService.ts:925-1055`; the check was observed, the full conversion was read).
- Switching an invoice from external back to internal tax (`taxSourceActions.ts:301`; read).
- Saving an existing draft that already holds such a line (`BillingEngine.recalculateInvoice`; read).

**A service with no tax rate is different.** The manual invoice screen saves it with $0 tax in every case above (observed), because "no rate" on a service means Non-taxable. This plan does not change that. See question 3.

### Recurring runs (observed)

| Case | Result |
| --- | --- |
| Client default expired, service uses that region | Refused, `NO_TAX_RATE`; names the region only |
| Client default expired, service rated in another, active region | Billed with the right tax |
| Client default expired, service has no tax rate | Billed, $0 |
| Exempt client whose own default has expired | Billed, $0 |
| Tenant default expired, client has no default, service rated in another active region | Refused, although the default is not needed |
| Tenant default expired, client has no default, service has no tax rate | Refused, although nothing is taxable |
| **No tax setup at all** | **Refused**: "does not have a default tax region configured" |
| **Exempt client with no default, tenant default expired** | **Refused**, same message |

The last four come from the gate at `invoiceGeneration.ts:3676-3692`, or from provisioning at `billingEngine.ts:1158` when the client has no settings row. The gate logs the real cause and replaces it with the generic message.

## 3. The rule

Refuse only when **a line with a positive taxable amount depends on a default rate that cannot be used today**. Checks run in this order:

1. Client exempt, line not taxable, or reverse charge: $0, save.
2. The line has a region with an active rate: tax at that rate, save. The default is not consulted.
3. The line has a region with no active rate: refuse, as today. If the client's default is in that region, also name it.
4. The line has no region: use the default rate.
   - Usable: tax at that rate.
   - Unusable, but its region has another active rate: tax at the region's rate. REST already does this, and quotes would now match.
   - Unusable otherwise: **refuse and name the rate**.
5. There is no default rate:
   - No rates at all: $0, save. This is "no tax setup".
   - Every rate is switched off, or none has started yet: $0, save. An existing test pins the switched-off case (`quoteTaxEngine.test.ts`, "no tenant default and no active rate").
   - An active rate has passed its end date and none replaced it: **refuse and name the rate that ended last**. See question 1.

"Unusable" means missing, switched off, past its end date, not started, limited to another currency, or (for a tenant default) in a switched-off region.

## 4. Changes

### 4.1 Name the rate: `shared/billingClients/defaultTaxRate.ts`

- Add `UnusableDefaultRate`: `{ taxRateId, label, regionCode, problem, date?, source }`. `problem` is `missing | inactive | ended | not_started | region_inactive | currency`. `source` is `client | tenant | none_set`. `label` is the description, percentage and region, for example `New York Tax 8.875% (US-NY)`; without a description it uses the region name.
- Add a read-only `describeUnusableRate(conn, tenant, rateId, date, currency)`. It runs only on the failure path.
- Attach the detail to `InvalidDefaultTaxRateError` as an optional field. Its current message stays as the fallback.
- `planClientDefaultTax` (line 491): when it returns `none` because of `NoActiveTaxRateError` (line 522), add the last-ended active rate if there is one. The initializer ignores it, so **creating a client still works**.

### 4.2 Stop reporting $0 as resolved: `shared/billingClients/taxEngine.ts`

In `calculateTaxForAmount`:

- **No stored default (line 571):** call `planClientDefaultTaxRate` whenever the client has no default of its own, not only when the settings row is missing. This closes the "settings row but no default" case. It also means that client is taxed when the tenant default is valid; see question 2.
- **Unusable default (line 727):** try the default's region through the existing regional branch. If that finds nothing, return `invalid_default_rate` with the rate detail.
- **No default (line 701):** return `invalid_default_rate` if the plan carries a last-ended rate; otherwise keep $0.
- **Region with no rate (line 665):** keep `no_rate`, and add the rate detail when the client's default is in that region.
- Return the new refusals only for a positive amount, so zero-value quote lines are not flagged.

Exemption, taxability and reverse charge are already checked first. Do not move them.

`calculateTaxForPeriod` already refuses these cases and has no production caller. Only its message changes.

### 4.3 Turn it into a refusal: `packages/billing/src/services/taxService.ts:25`

`noTaxRateError` keeps the two existing codes and adds parameters, so API clients that match on the code are unaffected.

| Code | Message |
| --- | --- |
| `INVALID_DEFAULT_TAX_RATE` | The default tax rate New York Tax 8.875% (US-NY) ended on 2024-06-01, so tax cannot be calculated for this client. Extend that rate or choose another default, then try again. |
| `NO_TAX_RATE` | No active tax rate(s) found for region US-NY on date 2027-01-01. This client's default rate, New York Tax 8.875% (US-NY), ended on 2024-06-01. |

The `NO_TAX_RATE` text keeps its current opening because `FinancialService.ts:67` matches on it.

Everything that calls `calculateAndDistributeTax` then refuses without further change: manual invoices, REST, sales orders, hour blocks, tax source switches, draft edits, recurring runs and the extension host API.

### 4.4 Recurring gate: `packages/billing/src/actions/invoiceGeneration.ts:3676-3692`

- Keep the attempt to set up the client's default. Catch only `InvalidDefaultTaxRateError` and continue. Let any other error fail the run; today it is swallowed.
- Remove the "does not have a default tax region" refusal. `region_code` is used nowhere else in the function.
- `calculateAndDistributeTax` (line 3947), inside the save transaction, decides. A refusal there rolls the invoice back and leaves the period due, which #5268 already tests.
- `billingEngine.ts:1158`: also continue on `InvalidDefaultTaxRateError`, so a rate the run does not need cannot stop it. Missing settings are already read as defaults.
- Remove the matching pattern at `server/src/lib/api/services/InvoiceService.ts:181`.

Ship 4.2 and 4.4 together. Removing the gate alone would let recurring runs save a silent $0 for a taxable charge with no region, such as the older fixed-price charges at `invoiceService.ts:1733`.

### 4.5 Quotes

The engine is shared, so quotes change too. A quote line in this state is flagged "tax unresolved" instead of showing $0, and conversion is refused.

- `quoteRowTax.ts:186` and `:272` already carry the `invalid_default_rate` message. Pass the rate detail as well.
- Pass it on in `quoteConversionService.ts:774` and its workflow copy, `crmWorkerDal.ts:384`.
- Update the comment at `InvoiceService.ts:851`, which says such a client "simply gets no tax".

### 4.6 Text

Translations cannot take an English reason as a parameter, so each reason needs its own string. `TAX_RATE_COVERAGE_GAP_REGION` already sets this pattern.

- Add `INVALID_DEFAULT_TAX_RATE_ENDED`, `_NOT_STARTED`, `_INACTIVE`, `_REGION_INACTIVE` and `_CURRENCY`, plus `NO_TAX_RATE_DEFAULT_ENDED` and `NO_TAX_RATE_DEFAULT_INACTIVE`, to `msp/invoicing.json` in all 12 locales. Any other combination falls back to the existing strings.
- Choose the string in one helper beside `taxConfigurationMessageKey` (`manualInvoiceErrors.ts:87`). Use it in `manualInvoiceErrorTranslation.ts` and `invoiceGenerationActionErrors.ts`.
- `recurringBillingRunFailure.ts:44-53` recovers the code from the exact key. Teach it the new keys, or recurring failures lose their code.

## 5. Who can still bill

| Client | Today | After |
| --- | --- | --- |
| No tax setup, one-off invoice | Saves, $0 | Same |
| No tax setup, recurring | **Refused** | Saves, $0 |
| Exempt or reverse charge, one-off invoice | Saves, $0 | Same |
| Exempt or reverse charge with no default, recurring | **Refused** | Saves, $0 |
| Only non-taxable lines, default expired, recurring | Refused if the client has no default | Saves, $0 |
| Line rated in an active region, default expired | Manual saves; recurring refused if the client has no default | Saves with tax |
| External tax or a tax provider | One-off skips Alga's rates; recurring still hits the gate | Both skip Alga's rates |

Read, not run: recurring runs for reverse-charge clients, one-off invoices for a line rated in an active region, and the external tax row.

## 6. Tests

Database tests need a throwaway Postgres: the harness changes role settings for the whole instance. "Fails today" means the case was observed to behave wrongly on `13fa14f6a0`.

| # | Test | Where | Fails today |
| --- | --- | --- | --- |
| 1 | REST create; tenant default expired, settings row, no client default: 422 naming the rate, nothing saved | `taxRefusalEntryPoints.db.test.ts` | Yes |
| 2 | Same with the default switched off | same | Yes |
| 3 | REST create; no default set, only rate expired: 422 naming the rate | same | Yes |
| 4 | REST create; client default expired: refused and **names the rate** | same | Yes, on the name |
| 5 | Quote conversion; client default expired: refused, no invoice, quote not marked converted. Billing and workflow copies | `quoteTaxEngine.test.ts` | Yes |
| 6 | Quote; expired default with a newer rate in its region: taxed at the newer rate, same as REST | same | Yes |
| 7 | Recurring; no tax setup: invoice saved, $0 | `recurringTaxRefusal.db.test.ts` | Yes |
| 8 | Recurring; exempt client, no default, tenant default expired: saved, $0 | same | Yes |
| 9 | Recurring; default expired, service rated in another active region: saved with tax, with and without a settings row | same | Yes |
| 10 | Recurring; client default expired, service in its region: refused, names the rate, nothing saved, period still due; bills after the rate is extended | same | Yes, on the name |
| 11 | Recurring; taxable charge with no region and an expired default: refused and rolled back | same | No, the gate refuses it; guards 4.4 |
| 12 | REST; no rates, exempt client, reverse charge, every rate off, only a future rate: each saves $0 | `taxRefusalEntryPoints.db.test.ts` | No, guards section 5 |
| 13 | Creating a client while every rate is expired still works | `clientCreation.test.ts` | No, guards 4.1 |
| 14 | Each reason picks its own string; recurring failures keep their code | `taxConfigurationErrors.test.ts` | Yes |
| 15 | REST; settings row, no client default, valid tenant default: taxed (only if question 2 is approved) | `taxRefusalEntryPoints.db.test.ts` | Yes |

Tests that pin the old behavior and must change:

- `packages/billing/tests/tax/taxService.calculateTax.test.ts:327` expects $0 for an inactive default. Change it to expect the refusal.
- Line 316 of the same file expects $0 with no default. Keep the result; its mock needs rows for the extra lookup.

Then run the #5268 suites again, plus the quote, client creation and locale checks. In a browser, check a refused and a repaired recurring run, and a refused quote conversion.

## 7. How many tenants are affected

| Database | Tenants | Clients |
| --- | --- | --- |
| **This card's dev database** (1 seeded tenant, 3 clients, 1 active rate; run 2027-01-01) | **0** | **0** |
| **Production** | **Not counted** | **Not counted** |

The dev figure says nothing about customers. Run the query on production before the review guide is written, and put the production number in the guide. It has not been run on Citus.

The headline is `tenants_with_no_region_clients` in the `TOTAL A+B+C` row. If the query returns no rows, the count is 0. It was checked on the throwaway database against 10 tenants in known states plus 5 that must be excluded, and placed all of them correctly.

It counts tenants whose setup could trigger the problem today, not invoices that were saved wrongly. Some are already refused by #5268. Row D is shown for question 1 and is not in the total.

```sql
BEGIN TRANSACTION READ ONLY;
WITH usable AS (          -- rates that could be assigned as a default today
  SELECT r.tenant, r.tax_rate_id, r.region_code,
         (r.is_active IS TRUE AND r.start_date <= CURRENT_DATE
          AND (r.end_date IS NULL OR r.end_date > CURRENT_DATE)) AS rate_ok,
         (r.is_active IS TRUE AND r.end_date <= CURRENT_DATE) AS lapsed,
         COALESCE(g.is_active, false) AS region_ok
  FROM tax_rates r
  LEFT JOIN tax_regions g ON g.tenant = r.tenant AND g.region_code = r.region_code
), tenant_rates AS (
  SELECT tenant, COUNT(*) AS rates, COUNT(*) FILTER (WHERE rate_ok AND region_ok) AS usable_rates,
         COUNT(*) FILTER (WHERE lapsed) AS lapsed_rates
  FROM usable GROUP BY tenant
), client_state AS (
  SELECT c.tenant, c.client_id,
         (c.region_code IS NULL OR c.region_code = '') AS no_region,
         s.client_id IS NOT NULL AS has_settings,
         CASE
           WHEN d.client_id IS NOT NULL THEN
             CASE WHEN COALESCE(dr.rate_ok, false) THEN NULL ELSE 'A: client default rate unusable' END
           WHEN ts.default_tax_rate_id IS NOT NULL THEN
             CASE WHEN COALESCE(tr.rate_ok AND tr.region_ok, false) THEN NULL ELSE 'B: tenant default rate unusable' END
           WHEN t.usable_rates = 0 AND t.lapsed_rates > 0 THEN 'C: no default set, rates have expired'
           WHEN t.usable_rates = 0 AND t.rates > 0 THEN 'D: no default set, rates switched off or not started'
         END AS state
  FROM clients c
  LEFT JOIN client_billing_profiles p
    ON p.tenant = c.tenant AND p.client_id = c.client_id AND p.is_default
  LEFT JOIN client_tax_settings s
    ON s.tenant = c.tenant AND s.client_id = c.client_id AND s.billing_profile_id = p.billing_profile_id
  LEFT JOIN client_tax_rates d
    ON d.tenant = c.tenant AND d.client_id = c.client_id AND d.is_default AND d.location_id IS NULL
  LEFT JOIN usable dr ON dr.tenant = d.tenant AND dr.tax_rate_id = d.tax_rate_id
  LEFT JOIN tenant_settings ts ON ts.tenant = c.tenant
  LEFT JOIN usable tr ON tr.tenant = ts.tenant AND tr.tax_rate_id = ts.default_tax_rate_id
  LEFT JOIN tenant_rates t ON t.tenant = c.tenant
  WHERE c.is_inactive IS NOT TRUE
    AND c.is_tax_exempt IS NOT TRUE
    AND s.is_reverse_charge_applicable IS NOT TRUE
)
SELECT COALESCE(state, 'TOTAL A+B+C (distinct)') AS state,
       COUNT(DISTINCT tenant) AS tenants,
       COUNT(DISTINCT tenant) FILTER (WHERE no_region) AS tenants_with_no_region_clients,
       COUNT(DISTINCT client_id) AS clients,
       COUNT(DISTINCT client_id) FILTER (WHERE no_region) AS no_region_clients,
       COUNT(DISTINCT client_id) FILTER (WHERE no_region AND has_settings) AS no_region_clients_with_settings_row
FROM (SELECT *, state NOT LIKE 'D:%' AS refused FROM client_state WHERE state IS NOT NULL) x
GROUP BY GROUPING SETS ((state), (refused))
HAVING state IS NOT NULL OR refused
ORDER BY 1;
COMMIT;
```

## 8. Limits and risks

- **More refusals on release day.** Tenants in the count will see one-off invoices and quote conversions refused. Mention this in the release note.
- **Quotes saved earlier keep their $0.** A quote saved before this change stores $0 as a real tax. While the rate is expired, conversion is refused. Once the rate is fixed, conversion copies the stored $0 unless the quote was recalculated first (`quoteConversionService.ts:959`). Flagging those quotes would need a data change and is not included.
- **Refused saves can leave gaps in invoice numbers**, as in #5268.
- **Dates:** tax uses the server's current date, not the invoice date (`invoiceService.ts:2874`). Around midnight, a rate can end a few hours early or late for the tenant. Unchanged.
- **Cause not addressed:** `updateDefaultClientTaxRate` accepts an expired or inactive rate as a client's default. Blocking that is a separate change.

## 9. Questions

1. **No default is set and every rate has expired: refuse?** Recommended: yes, because one rate was being used as the default until it ended. Tenants that switched every rate off would still bill at $0, since that looks deliberate.
2. **Should a client with a settings row but no default be taxed at the tenant's valid default?** Recommended: yes. Otherwise, fixing the expired rate turns the refusal back into a silent $0. Recurring runs already assign the tenant default to these clients. The catch is that some clients who get $0 on REST invoices and quotes today would start being charged tax.
3. **Should a service with no tax rate get a warning on the manual invoice screen?** It saves $0 by design and is the only silent $0 reproduced from that screen. Recommended: leave it out of this card.
