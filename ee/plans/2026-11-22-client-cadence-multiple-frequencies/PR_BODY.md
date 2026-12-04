# Bill and report the client's actual cadence

A quarterly 900.00 fixed line on a monthly client invoices 900.00 every month
under client cadence. This PR implements Option 1: rates are explicitly per
client billing period, and reports normalize by that client's cycle. Engine
invoice amounts do not change. Contract-anniversary scheduling is preserved.
There is no migration of customer data.

## Deployment impact

On deployment, a client-cadence line whose stored frequency differs from its
owner client's cycle receives a mismatch badge and appears in the audit panel.
Its monthly valuation changes to use the client's cycle, although its invoice
amount does not change. This includes non-monthly clients whose lines retained
the "monthly" default, so the affected population may be common. For example,
a 900.00 quarterly-labelled line on a monthly client now reports 900.00 MRR,
matching its existing 900.00 monthly charge; it previously reported 300.00.

The MSP explicitly resolves each mismatch by confirming that rate per client
period, or by choosing contract cadence at the authored supported frequency.
Unrelated edits and requests repeating stored values preserve the stored
frequency. Client cycle changes refresh only lines matching the previous cycle;
legacy mismatches are retained. The existing cycle-change preview states the
number of live affected lines and that their per-period rates do not scale.

## Authoring, copying and conversion

- The wizard, quick-add, custom dialog, line editor, template steps and previews
  state the client schedule and rate basis. They point to contract cadence for
  a different frequency. Contract cadence offers monthly, quarterly,
  semi-annually and annually. Weekly/bi-weekly values reset to monthly when
  switching into contract cadence.
- The header's frequency is read-only whenever active lines determine it,
  including when the client schedule lookup fails or is forbidden. Saving a
  header does not write a frequency the user did not edit. Alias spellings such
  as annual/annually do not produce a false "Mixed" label.
- If a line's client schedule cannot be read, its frequency displays as unavailable
  instead of showing the authored frequency as though it were billed. Cadence
  changes wait for a readable cycle; unrelated edits preserve stored frequency.
  Scope denials return localized permission errors, and the recurring pricing
  panel displays boundary-load failures without inventing a billing period.
- Divergent client-cadence preset/template copies require a decision before the
  first write: preserve the price and frequency on contract cadence, or charge
  that price every client period. Contract-cadence sources retain their intent.
  Quick Add remains atomic, and template draft resume does not pre-answer a choice.
- Quote conversion is deliberately different: a quote already records the
  frequency the customer accepted. A quarterly item on a monthly client
  automatically becomes a quarterly contract-cadence line, anchored to the
  contract start. Matching frequencies remain on client cadence. Divergent
  weekly/bi-weekly items refuse the entire conversion before any write, naming
  the item, its frequency, the client cycle and the correction needed. Both
  converters use the shared builder and cadence resolver. A null client cycle
  uses the engine's monthly default. UI actions and workflow errors retain
  localized refusal details.
- Appliance licensing in the Temporal package uses contract cadence for both
  airgap annual and connected monthly licenses. The monthly license therefore
  bills on its contract anniversary, rather than the client's invoice cycle.
- REST copies retain prepaid configuration and synchronize both recurring
  periods and prepaid issuances inside the copy transaction.
- Usage and seat-boundary reads work for clients with no default billing profile:
  they read the pre-profile calendar without provisioning a profile. Client
  calendar reads reached by user actions and REST copies enforce client scope.
- Every writer that reaches a client's billing calendar checks both owning and
  assigned client scope before reading the cycle, because the frequency refusal
  names that cycle. This covers generic/custom line creation, preset copying,
  line edits (`saveContractLineEdit`, `updateContractLine`), contract-line
  attachment and association updates (`contractActions` and
  `contractLineMappingActions`), the client-contract-line add/edit actions, and
  the REST line update. Out-of-scope requests return a localized permission
  denial without disclosing the cycle in a frequency refusal and without
  writing a line. A client-restricted MSP caller that previously received a
  400 naming another client's schedule now receives a 403.
- Recorded bucket windows take precedence over new calendar derivation. A partial
  recorded window whose cadence cannot be inferred can continue from the day
  after its end through the billed window end, subject to containment and
  non-overlap checks. A date inside recorded history reuses the original row.

## REST API release notes

The REST contract-line API now rejects a frequency it previously accepted and
silently ignored. A client that used to succeed on a legacy mismatched line now
gets an error when it changes the frequency to another divergent value. An edit
that does not change frequency or cadence still saves, including a full object
that repeats both stored values.

| Call | New refusal | What the caller should send |
| --- | --- | --- |
| Contract-line update (PUT; the same policy applies to partial/PATCH-style update bodies) | 400 `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` when a changed frequency differs from the client's cycle under client cadence, or a cadence switch leaves that divergence unresolved; also when a changed contract-cadence frequency is unsupported | Confirm the per-period rate and send the client cycle, or choose `cadence_owner: "contract"` with monthly/quarterly/semi-annually/annually |
| Contract-line update (PUT; partial/PATCH-style update bodies follow the same rule) | 409 `PROTECTED_CONTRACT_LINE_CADENCE_LOCKED` when changing cadence owner on a line with billed or claimed history | Keep the owner unchanged; confirm the current per-client-period rate by sending the client cycle, or create a prospective replacement line |
| `POST /api/v1/contract-lines/{id}/copy` | 400 `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` when a client-cadence source diverges and no decision is provided | Send `divergent_frequency_resolution: "contract-cadence"` to retain a supported authored frequency, or `"client-period"` to accept that price every client period |
| Template assignment/attachment: `POST /api/v1/client-contract-lines`, `POST /api/v1/contracts/{contractId}/contract-lines`, and `POST /api/v1/contracts` with `lines` | 400 `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` for the same unresolved divergence | Send the same resolution on the assignment or each `lines` entry. Unsupported contract frequencies must be corrected; contract cadence cannot bill weekly or bi-weekly |
| `POST /api/v1/quotes/{id}/convert` targeting contract or both | 400 `CLIENT_CADENCE_FREQUENCY_NOT_ALLOWED` when a weekly/bi-weekly recurring item differs from the client cycle | Correct the quoted frequency and price to the client period, change the client's schedule, or quote a supported contract frequency. The quote remains unconverted |

The existing `/contract-lines/{id}` route exports PUT, not PATCH; this PR does
not add a PATCH route. The conditions above describe partial update bodies as
well as whole-object updates, rather than promising a new HTTP method.
The error envelope includes the authored frequency, client cycle, supported
resolution choices and whether contract cadence can honor the source frequency.
A repeated assignment clone retains its existing 409 `CONFLICT` duplicate guard.
Generic contract-line create/bulk-create keeps its existing unowned shape; this
PR does not add `contract_id` to those requests. Validation runs when a line is
attached to a client-owned contract. OpenAPI and both MCP registries already
contain the copy-resolution schema changes; this review changes no schemas.

## Operator exposure sizing

Operator-provided production read-replica results from 2026-12-03: 469
non-template contracts, 19 with a null owner; none of those 19 has a
`client_contracts` row, and no assigned contract has an owner different from its
assignment's client. No billable assignment was invisible to the owner-based
audit in that check. These are supplied review findings, not a query run by this
implementation session.

This read-only query counts mismatches per tenant, with the operator's exclusions.
Its whole-value alias folding matches `canonicalCadenceSql`, including annual,
semiannual and bi-weekly aliases. Production execution and any customer credits
or corrections require separate operator approval.

```sql
WITH aliases(spelling, cadence) AS (
  VALUES ('annual', 'annually'), ('semiannually', 'semi-annually'),
         ('semi_annually', 'semi-annually'), ('semi-annual', 'semi-annually'),
         ('bi_weekly', 'bi-weekly')
)
SELECT cl.tenant, count(*) AS mismatched_lines,
       count(DISTINCT ct.owner_client_id) AS clients
FROM contract_lines cl
JOIN contracts ct ON ct.tenant = cl.tenant AND ct.contract_id = cl.contract_id
JOIN clients cli ON cli.tenant = ct.tenant AND cli.client_id = ct.owner_client_id
JOIN tenants t ON t.tenant = cl.tenant
LEFT JOIN aliases authored ON authored.spelling = lower(trim(cl.billing_frequency))
LEFT JOIN aliases billed ON billed.spelling = lower(trim(cli.billing_cycle))
WHERE cl.cadence_owner = 'client'
  AND t.client_name NOT IN ('Northwind Managed IT', 'Nine Minds LLC')
  AND coalesce(authored.cadence, lower(trim(cl.billing_frequency)))
   <> coalesce(billed.cadence, lower(trim(cli.billing_cycle)))
GROUP BY cl.tenant
ORDER BY mismatched_lines DESC;
```

## Known limitations and follow-up

- REST `ClientService.update` still writes the client cycle directly, outside
  `applyClientCadenceChange`. It does not receive period regeneration or selective
  frequency refresh. This was explicitly excluded from this card. Account mapping
  and client merge likewise retain their existing writers.
- A bucket with contiguous recorded history on a plan-anchored window keeps that
  window until usage has a gap. Its allowance window and invoice period can stay
  misaligned until then; no cut-over or history rewrite is introduced. Settlement
  uses the usage period's end inside the service period and does not double count.
- The audit's `asOfDate` is UTC. Near midnight it can be a day ahead of a US tenant.
  This minor issue is deferred without changing the audit date code.
- Option 2 is deferred in [the follow-up PRD](PRD.md): multiple-client-cycle
  service periods, one invoice-window assignment per period, canonical timing
  selection, rollout parity, gap repair, billed-through readers, anchor rules and
  cycle-change fallback rules. No second scheduler is introduced here.
- MRR rate-resolution changes, pricing-schedule valuation and discount valuation
  belong to the separate card. This card changes effective-frequency selection
  and normalization only.

## Automated review response

Three items from the automated review of this PR were addressed; one was
declined as incorrect.

- Declined. The review reported the `'use server'` directive in
  `packages/billing/src/actions/contractActions.ts` as invalid because a comment
  precedes it. A directive prologue may follow comments — only a *statement*
  before it would demote it — and these two lines are byte-identical to `main`.
  No change was made.
- `contractActions.ts` imported `clientCadenceFrequencyRule` twice, under both
  the `@alga-psa/shared/...` and `@shared/...` spellings. Merged into the single
  spelling the file already uses for its other eight shared imports. The
  duplicate was benign only because `isClientCadenceFrequencyNotAllowedError`
  falls back to a duck-typed `code` check behind its `instanceof`; one specifier
  removes that latent two-class-identity hazard.
- The frequency audit panel hides itself at a zero count, so a failed initial
  load rendered exactly like a clean tenant. A message error or a thrown error
  now renders a short translated line; a permission error still hides the panel,
  since a subject who may not read the audit is not shown an error about it.
- The custom contract line dialog keeps Save disabled until the client's billing
  cycle is known, but `ContractLines` defaults `clientId` to null. On a contract
  with no client, the only sentence on screen blamed billing read access and
  sent the reader to an administrator — a fix that cannot work, because there is
  no client to be permitted to. That case now names the real reason and the
  choice that does save. The refusal itself is unchanged.

A later review found the sibling dialog on the same screen still carrying that
dead end, and there the refusal itself was wrong: "Add from Presets" disabled
Add whenever the client's cycle was missing, so on a client-less contract it
could never add a preset, behind the same billing-read-access sentence. The copy
never needed the cycle — with none to compare against,
`resolveClientCadenceFrequencyIntent` returns `ok-client-cycle` and the preset's
own frequency is stored, exactly as before this card. `AddContractLinesDialog`
now takes `clientId` and gates both the refusal and that sentence on a client
being assigned; the contract header's cycle notice carries the same guard.

The line editor on that screen was the last copy of the same mistake, and the
worst of them: with no client it disabled the Cadence Owner select in BOTH
directions — including the move to the contract's own schedule, which needs no
client cycle at all — behind the sentence "the client's billing schedule is
unavailable", and the Frequency cell read "Client schedule unavailable" instead
of the line's stored frequency. The server refuses none of it
(`resolveAuthoringBillingFrequency` returns the authored frequency when there is
no client cycle), so the screen was stricter than the rule it enforced, on
exactly the 19 non-template contracts with a null owner and no `client_contracts`
row. The disable, the handler guard and the notice now test
`clientId && !clientBillingCycle`; a client-less contract instead gets the
"no client is assigned" notice on a client-cadence line, and the Frequency cell
shows the stored frequency as it did before this card. The three other readers
of a missing cycle on this path were checked against the same rule and left
alone: `CreateCustomContractLineDialog` (the client-less case already has its own
notice and its Cadence Owner select is enabled, so the save refusal is an
answerable one, not a dead end), `useContractLinePresetSelection`
(no cycle → no divergence to answer, which is what the server concludes too) and
`wizard-steps/templateLineFrequency.ts` (templates have no client by design).

## Validation

The committed reproduction covers six monthly windows: the quarterly fixed line
charges 900.00 per window and the annual line charges 12,000.00 per window, with
monthly valuations matching those amounts. No engine amount changes were made.
Focused verification for this review is recorded in [REVIEW_ABC.md](REVIEW_ABC.md).
