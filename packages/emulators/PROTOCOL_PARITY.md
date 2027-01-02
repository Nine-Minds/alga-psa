# Provider protocol coverage

Reviewed 2026-09-08. This inventory supplements the [suite guide](README.md).
It records bounded evidence, not complete vendor compatibility. Native test
results below are recorded runs, not a claim that the
current revision passed the full CI or browser matrix.

| Surface | Implemented and exercised | Evidence boundary / remaining gap |
| --- | --- | --- |
| Teams organizer lookup | Both workspace and EE `saveTeamsIntegrationSettings` obtain a token and resolve an organizer by UPN through native Graph HTTP; journal proves the token POST and user GET. Graph also accepts directory object ID and preserves unknown-user 404. Both save actions preserve existing settings after an unresolved organizer and recover when the directory user becomes available. | [Consumer tests](msgraph/tests/teamsOrganizerRouting.test.ts), [wire tests](msgraph/tests/smoke.test.ts). Auth/storage seams are isolated. This does not exercise a browser profile form, tenant consent, SSO, or live directory behavior. Production and absent-gate override rejection are separate action tests. |
| Google Calendar recurring series | `events.list` with `singleEvents=true` expands a series master into instance-id occurrences carrying `recurringEventId` / `originalStartTime`, in the master's own zone (14:15Z/15:15Z across DST); capped instance count for an unbounded series (default 730, the production figure), `showDeleted` tombstones for a cancelled occurrence, stored exceptions for an edited one, `EXDATE` honoured, `_R` split masters separate, paging plus `nextSyncToken` with `410 fullSyncRequired` on expiry. | [HTTP + contract tests](google-calendar/tests/calendar.test.ts) against the real routes the googleapis client calls. One primary calendar; push channels are recorded but never called back, so webhook delivery, attendee/ACL semantics and reminders stay unverified here. |
| QBO consumer refresh/retry | Actual `QboClientService` recovers from API 401 through HTTP refresh, persists replacement credentials, and retries once. Revoked refresh does not overwrite credentials or replay; another API 401 stops after one refresh. | [Consumer tests](qbo/tests/clientRecoveryConsumer.test.ts). Native Axios/vendor HTTP with private memory secret storage and mocked disconnect coordination. This does not prove cross-process refresh locking, a database transaction, or Intuit retry-window parity. |
| QBO company authorization | Selected company is bound to the authorization code and retained by access/refresh credentials. Wrong-company reads and writes are rejected before entity mutation. | [HTTP tests](qbo/tests/smoke.test.ts) authorize companies independently and check the boundary before/after refresh. `403 / SIM_REALM_MISMATCH` is an explicit emulator guard; the exact Intuit rejection envelope is not independently verified. |
| QBO revocation | Basic authentication + JSON token; either access or refresh token can revoke the modeled grant family. Independent grants survive; invalid/foreign clients cannot revoke it. | [HTTP tests](qbo/tests/tokenRevocation.test.ts). Unknown/repeated success and grant-family invalidation are RFC-based model choices, not live Intuit observations. Existing immediate refresh-token consumption still lacks Intuit retry-window parity. |
| Xero revocation | Basic authentication + form refresh token, empty 200; removes connected organisations and rotated credentials. | [Lifecycle HTTP tests](xero/tests/tokenLifecycle.test.ts), [model limits](xero/README.md). One resource owner per client; immediate access-token invalidation is deterministic emulation, not measured JWT propagation. Unknown/repeated/foreign-token success follows RFC 7009. Direct access-token revocation is not modeled. |
| Actual accounting cleanup consumers | Real `revokeAccountingOAuthGrant` for each provider reaches the journaled vendor route. Success rejects credentials; Xero also verifies connection removal after fresh authorization. Failed cleanup logs without throwing and preserves usable credentials. | [QBO consumer](qbo/tests/accountingCleanupConsumer.test.ts), [Xero consumer](xero/tests/accountingCleanup.test.ts). Native HTTP with guards against external destinations; auth/state/logger seams are isolated. This is the cleanup helper, not the entire denied OAuth callback, database rollback, disconnect UI, or a running worker. |
| Xero accounting API | Invoice and contact reads and writes, paging, `If-Modified-Since`/304, dates, statuses, validation, tax, `Idempotency-Key`, rate limits, OAuth codes and connections follow the published pages. | [Behaviour, pages, differences fixed and open questions](xero/README.md#documented-behaviour); `xero/tests/docs*.test.ts`. The real `XeroClientService` is exercised for provisional-number lookup, 304 polls and lost-response recovery ([consumer tests](xero/tests/productConsumer.test.ts)); it does not honour `Retry-After` (recorded as an expected failure). Documentation and OpenAPI only: nothing was compared with a real Xero organisation, and AVALARA is refused because its real response is unknown. |
| Stripe callback redirects | HTTP 302/307 count as delivery failures; redirect destination receives no request and independent callbacks still receive valid signed payloads. | [Redirect tests](stripe/tests/webhookRedirect.test.ts). SDK verification covers signatures and delivery time; no live sandbox capture, exhaustive event schema, or automatic retry/backoff parity is implied. |
| Level REST consumer | Alga's real `LevelIoApiClient` over HTTP: `testConnection`, group hierarchy across pages, devices with `include_*` sections and `ancestor_group_id`, alerts by device/status, resolve, updates, 401 envelope, 429 retry on `Retry-After`, persistent 429/5xx errors. | [Consumer tests](levelio/tests/restConsumer.test.ts). Shapes follow the OpenAPI definition only; no live Level capture. The incremental-sync check applies the sync engine's `last_seen_at` filter by hand, not `runLevelIoFullSync`. |
| Level outbound (route) | Alga's fixed route exercised through the real EE route and a migrated database: signed native webhooks (`X-Level-Signature` over the raw body) are accepted, create tickets, reset on `alert_resolved` and no-op on a re-run of the same `event_id`; Alga's fallback automation template (documented system variables only) produces distinct alerts and tickets; the old literal `{{alert_id}}` template is rejected. Fixed 2026-10-15; no emulator behavior was changed for the fix. | [Route integration test](../../ee/server/src/__tests__/integration/levelioEmulatorRoute.integration.test.ts), [webhook tests](levelio/tests/webhooks.test.ts), [automation tests](levelio/tests/automation.test.ts). Secrets and event publishing are stubbed. Level-side delivery behavior beyond the documented points below is modeled, not observed. |
| Huntress REST consumer and poll cycle | Alga's real `HuntressClient` over HTTP: the documented `{ account }` envelope, `listOrganizations` across pages with `limit=500` + `page_token`, `getOrganization`/`getAgent` 404 → null, the exact `listIncidentReportsPage` query string with `updated_at desc` ordering, 429 retried twice on `Retry-After` and the third propagated, 5xx propagated. `pollHuntressIncidents` then runs end to end on a migrated database: backfill window, mapped-board routing with the severity→priority map, fallback routing plus on-demand organization discovery, hostname asset match, status-change note, auto-close, cursor advancing only past successes, list failure leaving the cursor and `last_incremental_sync_at` untouched, and a retried 429. | [Client consumer test](../../ee/server/src/__tests__/integration/huntressEmulatorApiClient.integration.test.ts), [poller test](../../ee/server/src/__tests__/integration/huntressEmulatorPoller.integration.test.ts), [wire tests](huntress/tests/rest.test.ts), [escalation wire tests](huntress/tests/escalations.test.ts). Shapes follow the published OpenAPI document only; no live Huntress account was used. Secrets, the tenant Knex handle and event publishing are stubbed. Escalation ingestion is not on this branch (PR #3814), so the escalation surface has vendor-contract coverage only, no consumer coverage. Org sync (`runHuntressOrgSync`) and the settings UI are not exercised here. |
| Temporal Stripe routing | Actual subscription-metadata POST and tenant-deletion DELETE use the configured SDK endpoint; missing override retains production default and malformed overrides fail. | [Native consumer tests](../../ee/temporal-workflows/src/config/__tests__/stripe-client-routing.test.ts). Two of five migrated constructors have individual HTTP journeys. DB/secrets/activity context are mocked; no running Temporal worker or workflow-engine routing proof. |
| Stripe billing addresses | Customer `address`/`phone` (API and seeder) and Checkout `customer_details` filled at completion from the hosted form or `complete-session` `billingDetails`; `billing_address_collection` `auto` collects postal code and country, `required` the full address. Checkout does not write the address back to the customer. | [Billing address tests](stripe/tests/billingAddress.test.ts) read through the Stripe SDK. Stripe's country-specific postal-code rules, address validation and Link autofill are not modeled. |
| Stripe Connect onboarding & accounts | Connected accounts (`/v1/accounts`, `/v1/account`, `/v1/accounts/:id`, `reject`, `login_links`, `capabilities`) supporting `express`, `custom`, `standard`, and `controller`-configured accounts; single-use 5-minute `/v1/account_links` (`account_onboarding` and `account_update` with `requirement_collection` enforcement); hosted Connect onboarding supporting complete, card-only, pending, early-exit, reject, and refresh flows; `account.updated` (with `event.account` and `data.previous_attributes`) and `capability.updated` events routed by `connect: true` on `/v1/webhook_endpoints` and delivered to config targets. | [Connect tests](stripe/tests/connect.test.ts) driven through the `stripe` v19.3.1 SDK and HTTP. Verified against Stripe SDK types and Stripe Connect documentation (Accounts, Account Links, Capabilities, Connect webhooks). Live Stripe KYC/identity verification, bank micro-deposits, Accounts v2 (`/v2/core/accounts`), Connect transfers and payouts are not modeled here; direct charges are covered by the corrections row below. |
| Stripe saved payment methods | SetupIntents with immediate confirmation (card and US bank account, decline, authentication, microdeposits), PaymentMethod reads, `Idempotency-Key` on customer and SetupIntent creation, account scoping. | [Saved-method](stripe/tests/savedMethods.test.ts) and [idempotency tests](stripe/tests/idempotency.test.ts), using AlgaPay's form encodings and the `stripe` 19.3.1 SDK. Shapes follow SDK types and Stripe documentation; no live sandbox capture. |
| Stripe direct-charge corrections | Seeded charges; reads of charges, refunds, disputes, application fees, fee refunds and balance transactions; refund, dispute, late ACH return and application-fee actions with signed webhooks. No PaymentIntent calls, API refund creation or payouts. | [Read](stripe/tests/corrections.test.ts), [action](stripe/tests/correctionActions.test.ts), [webhook](stripe/tests/correctionWebhooks.test.ts) and [scope tests](stripe/tests/accountScope.test.ts). No live sandbox capture; the failed-refund and `charge_failed` accounting are model choices (see the [Stripe README](stripe/README.md#behaviour-chosen-by-the-emulator)). |

## Independent references and deliberate model choices

- Microsoft documents [user lookup by ID or UPN](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0).
  The local case-insensitive UPN lookup is not a live-provider drift check.
- QBO request/auth/success shape comes from Intuit's
  [OAuth client implementation](https://github.com/intuit/oauth-jsclient/blob/master/src/OAuthClient.js)
  and [its tests](https://github.com/intuit/oauth-jsclient/blob/master/test/OAuthClientTest.js).
- Xero documents refresh-token revocation in its
  [token guide](https://developer.xero.com/documentation/guides/oauth2/token-types).
  The [OAuth FAQ](https://developer.xero.com/faq/oauth2) separately grounds
  the 30-minute rotated-token retry and 60-day unused-token expiry tests.
- [RFC 7009](https://www.rfc-editor.org/rfc/rfc7009.html#section-2.2)
  supplies invalid/repeated-token success semantics. Do not present these as
  captured Intuit or Xero responses. Foreign-client handling also differs in
  the local models: QBO rejects with 400; Xero returns a non-mutating 200.
- Stripe documents [webhook HTTP status handling](https://docs.stripe.com/webhooks#fix-http-status-codes)
  and [signature verification](https://docs.stripe.com/webhooks/signature).
- Stripe Connect semantics come from Stripe's OpenAPI-generated SDK types (`stripe` 19.3.1: `Accounts.d.ts`, `AccountsResource.d.ts`, `AccountLinksResource.d.ts`, `Capabilities.d.ts`, `Events.d.ts`, `WebhookEndpointsResource.d.ts`) and Stripe documentation for Connect Accounts, Account Links (5-minute TTL, single-use `refresh_url` redirect, `return_url` non-completion rule), `account.updated` `previous_attributes`/`account`, and `connect: true` webhook endpoints.

## Recorded execution and topology limits

The [revocation/routing evidence](../../ee/docs/plans/2026-09-05-production-regression-prevention/evidence/provider-revocation-worker-routing.json)
records pre-fix failures and native passes for the new vendor routes and
Temporal consumers. The later [accounting consumer evidence](../../ee/docs/plans/2026-09-05-production-regression-prevention/evidence/accounting-consumers-and-artifact-verification.json)
records both cleanup consumers and 48 combined accounting tests. These are
separate from [earlier host browser journeys](../../ee/docs/plans/2026-09-05-production-regression-prevention/evidence/host-accounting-provider-journeys.json),
which tested accounting product flows on the revisions/configurations recorded
there; those browser runs do not establish the newly added cleanup paths.

Both Xero revocation variables and QBO's revocation variable must reach each
requesting process. Rendered Compose values prove configuration only. A generic
invalid-credential probe proves endpoint reachability, not that a real consumer
uses that endpoint. Completed [CI run 34287571495](https://github.com/Nine-Minds/alga-psa/actions/runs/34287571495)
tested merge revision `3c046458a0fca6cc43c63f9ac791154410a8a1e3` and passed
worker startup, candidate image identity and shared-secret checks in both editions.
It also executed the authored workflow through Temporal to successful persisted
state-node results, without provider actions. Its seven routing records identify
service classes; they do not establish coverage of every running replica.
The stricter per-container topology check in [run 34299806767](https://github.com/Nine-Minds/alga-psa/actions/runs/34299806767)
fails despite successful worker startup. Local repairs address Compose-generated
image names and enterprise profile selection; actual replica-level CI verification
is still pending. No whole-run green claim follows from the earlier bounded passes.
Running-process
provider journeys, the remaining
Temporal constructors, denied callback/disconnect journeys, and optional
sanitized live-provider drift checks remain explicit follow-up work.

Existing Graph calendar/OAuth/notification contract checks are listed in the
[suite guide](README.md#unsupported-graph-operations). Named calendars, Microsoft
SSO/complete consent and scope enforcement, rich/lifecycle notifications, and
complete vendor payload schemas remain outside that coverage. Graph's explicit
501 `EmulatorUnsupportedOperation` is an emulator diagnostic, not a vendor
response contract. A successful route must never stand in for an unsupported one.


## Microsoft user callback evidence

The separate [NextAuth callback lane](../../ee/docs/plans/2026-09-05-production-regression-prevention/microsoft-coverage-boundaries.md#real-nextauth-callback-lane)
uses a test-only canonical-authority transport fixture, not the msgraph emulator's
OAuth endpoints. One native development run exercised actual application sign-in,
Microsoft account linking and invalid-state rejection with persisted identity
checks. CI registration is present; execution remains pending. It observed zero
JWKS requests and no nonce, so it does not establish application signature
verification, nonce rejection, or live Microsoft consent. This adds application
callback evidence without expanding the msgraph emulator's protocol-parity claims.

A second, narrower lane does use the emulator's OAuth endpoints:
[the SSO mapping-failure test](../../server/src/test/integration/nextAuthOptions.microsoftSimulator.integration.test.ts)
builds the app's `azure-ad` provider behind `MICROSOFT_SSO_EMULATOR_MODE`, then
replays the authorization redirect, the code exchange and the Graph `/me`
userinfo request before handing the response to the provider's own `profile()`
and `signIn` callbacks. It establishes that an Entra-shaped profile whose mail
matches no AlgaPSA user ends on a readable redirect instead of Auth.js
`error=Configuration`. It is not browser evidence and not OIDC evidence: the
emulator mints no signed id_token for this flow, so no signature, nonce or
consent check runs, and the AlgaPSA database and session store are fixtures.

The token endpoint reads client credentials from the form body
(`client_secret_post`) and from an HTTP Basic header
([`client_secret_basic`](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1),
form-urlencoded halves), because Auth.js sends the header by default and omits
the body fields. Both are grounded in RFC 6749 and in Microsoft's support for
either method; the emulator publishes no
`token_endpoint_auth_methods_supported` metadata, so this is not evidence about
which methods a given Entra application accepts.

## SMTP transaction evidence

The SMTP sink records bounded DATA transactions through the host request-history endpoint: acceptance, rejection, processing failure and interrupted transfers, with in-flight, dropped and reset-generation accounting. Records contain protocol, command, sequence, timestamps and outcome only; they contain no envelope, credentials or message content. Native transport tests cover these outcomes and isolation across reset. Greeting, envelope and authentication failures before DATA are not represented. The browser readiness consumer requires complete, nonempty SMTP evidence for the inbound-email journey; this is emulator observation, not live mail-provider parity.

## Level

Reviewed 2026-10-15 against the Level v2 OpenAPI definition at
[developers.level.io](https://developers.level.io) (endpoint and webhook
pages updated 2026-05-22), [About Webhooks](https://developers.level.io/reference/about-webhooks),
the [system variables](https://docs.level.io/en/articles/11321970-system-variables)
article and the [HTTP Request action](https://docs.level.io/en/articles/13909223-http-request-action)
article. No live Level account was used.

Documented and modeled:

- `Authorization: <api key>` with no scheme; 401 `{"error":"Access denied"}`,
  404 `{"error":"Record not found"}`.
- List parameters for groups, devices, alerts and updates, including
  `limit` (1–100, default 20), `starting_after`, `ending_before` and
  `{ data, has_more }`. Device detail sections only appear with their
  `include_*` flag. Online devices report `last_seen_at` as the current time.
- Group, device, alert and update field names. Ids follow Level's examples,
  unpadded base64 of `gid://level/<Type>/<n>`.
- Webhook envelope `{ event_type, event_id, occurred_at, data }` for all eight
  event types. Alert, device and group `data` use the same schemas as the REST
  resources. `event_id` stays constant across retries.
- `X-Level-Signature: sha256=<hex>` over the raw body, only when a secret is
  set, verified with Level's own Node.js snippet. No custom headers.
- Up to 3 retries with exponential backoff and jitter, 2+ minutes apart; only
  2xx succeeds; manual "Re-run request".
- System variable names and rendering rules (unreported values empty,
  booleans as text). HTTP Request action fields: URL, method, the three content
  types, header rows, body; 4xx/5xx marks the action failed.

Emulator choices, not confirmed against Level:

- Out-of-range `limit`, an unknown cursor, or both cursors at once answer
  400. Level documents no error for these.
- Rate limiting answers 429 with `Retry-After` and `{"error":"Too many requests"}`.
  Level documents neither the limit nor the envelope.
- `Bearer <key>` is rejected. Level documents only the bare key.
- `ancestor_group_id` includes devices directly in that group.
  `status=installed` on updates means `is_available: false` with an
  `installed_on` date.
- Deleting a group moves its children to its parent and ungroups its devices.
- Device webhook `data` carries every detail section.
- Retry delays are 2, 4 and 8 minutes plus up to 30 s of jitter. A redirect,
  a network error or a 10-second timeout counts as a failed delivery. A
  re-run does not start a new retry chain.
- System variable formatting where the article is silent: comma-separated
  lists with no spaces, `level_device_memory_formatted` as `16 GB`,
  `level_device_os_version` from the OS minor version. Substituted values are
  inserted as-is, with no JSON escaping.
- Unknown `{{tokens}}` are sent literally. The docs do not say this; production
  traffic to Alga on 2026-10-15 showed it.
- Action retries are immediate. The docs name a retries option without a
  schedule.
- `fire-alert`'s `webhookDataExtra` adds fields to alert webhook `data` that
  Level does not document. Treat anything set there as unverified.

Not modeled: group/tag/custom-field writes and the automations, activities
and custom-field REST endpoints (all answer 501); custom-field references and
any alert-specific variables in automations (Level documents none); webhook
endpoint management through the API; Level's own request-log UI.

Consumer drift (resolved): Level's device schema carries `disks` (`disk_type`,
`model`, `serial_number`, `size`) and no `disk_partitions`. Alga's
`LevelIoDevice` type and device mapper read the documented `disks` field, so
the emulator's payload and Alga's mapping agree. Level reports physical
capacity only; mapped storage entries carry `total_gb` without `free_gb` or
`utilization_percent`. `ee/server/src/__tests__/integration/levelioEmulatorApiClient.integration.test.ts` runs the mapper against the
emulator's `disks` payload.

## Huntress

Reviewed 2026-10-20 against the live Huntress API reference at
[api.huntress.io/docs](https://api.huntress.io/docs) and its OpenAPI document
[api.huntress.io/v1/swagger_doc.json](https://api.huntress.io/v1/swagger_doc.json)
(fetched 2026-10-20), cross-read against the third-party mirror at
[github.com/api-evangelist/huntress](https://github.com/api-evangelist/huntress)
(`openapi/huntress-*-api-openapi.yml`). No live Huntress account, credential or
request was used; only the public documents above.

Documented and modeled:

- HTTP Basic auth, `Authorization: Basic base64(api_key:api_secret)`. Every
  operation documents a single auth failure response: `403` "There was an issue
  with your API credential or permissions."
- `GET /v1/account` → `{ account: {...} }` with `id`, `name`, `subdomain`,
  `status` (`enabled|disabled`), `support_type`
  (`huntress_supported|partner_supported|not_applicable`),
  `neighborhood_watch`, `billing_address`, `shipping_address`.
- Singular/plural response wrappers: `{ organization }`, `{ agent }`,
  `{ incident_report }`, `{ escalation }`; `{ organizations|agents|
  incident_reports|escalations, pagination }`.
- Pagination: `limit` 1–500 default 10, opaque `page_token`, and a `pagination`
  object of `next_page_token` / `next_page_url` ("Only displays when another
  page can be accessed").
- Sorting: `sort_direction` `asc|desc` default `desc`, `sort_field` default
  `id` with the per-resource enums — organizations `id|created_at|updated_at|
  name|key`, agents and incident reports `id|created_at|updated_at`,
  escalations `id|severity|due_at|created_at|updated_at`.
- Filters: organizations `name|key`; agents `organization_id|platform
  (windows|darwin|linux)|hostname|os|version`; incident reports
  `indicator_type` (the 13-value enum) `|status|severity|platform|
  organization_id|agent_id|psa_ticket_eid`; escalations `status|severity|
  subtype|organization_id|psa_ticket_eid`.
- Organization, Agent, IncidentReport, Escalation and EscalationWithEntities
  field names and types, including `Agent.ipv4_address` as "the primary address
  from" `ipv4_addresses`, `IncidentReport.remediations` as the first 10 items
  with `total_count`/`has_more`, and `psa_ticket_eids` on incident reports and
  escalations.
- `GET /v1/incident_reports/{id}` serves reports whose `status` is `draft`;
  the list endpoint does not, and `draft` is not a documented `status` filter
  value.
- The list endpoint serves `Escalation` (no `entities`); only
  `GET /v1/escalations/{id}` serves `EscalationWithEntities`.
- `POST /v1/escalations/{id}/resolution`: 201 `{ escalation,
  resolution_method }` with `resolution_method` `rule` (determination + scope
  supplied), `dismiss` (both omitted on an Unwanted Access escalation) or
  `direct` (a type that takes no parameters); 400 invalid parameters, 403
  credential/permission ("the default account API key is read-only"), 409
  already resolved, 422 not resolvable through the API. `determination`
  (`expected|unauthorized`), `scope` (`account|organization|identity`),
  `expiration_date`, `ip_address` and `revoke_and_disable_identities` follow
  the documented parameter rules.
- Rate limiting: 60 requests/minute per account on a sliding window, answered
  with 429.

Emulator choices, not confirmed against Huntress:

- The JSON body of an error. The docs give statuses and descriptions only, so
  every failure is `{"error":"<the documented description>"}`.
- `Retry-After` on a 429. The header is not documented, but Alga's client
  honours it, so the `rate-limit` fault sets it.
- `next_page_token: null` on the last page. The docs describe only presence or
  absence of a token; Alga's client treats both the same way.
- `page_token` contents: unpadded base64 of `<sort value>|<id>`, resumed by
  keyset comparison. The documented example token is base64 of a timestamp, so
  the shape matches; the semantics are ours. An undecodable token answers 400.
- An out-of-range `limit` is clamped to 1–500 and a non-numeric one falls back
  to the default 10; Huntress documents the bounds but no rejection. An unknown
  `sort_field`, `sort_direction` or filter enum value, and a non-integer path
  id, answer 400 ("there is an unexpected value in the API request").
- `severity` sorting ranks `low < high < critical`.
- 404 bodies for `GET`-by-id on an unknown record. Huntress documents 404 only
  in its general status table (the `PATCH`/`DELETE` operations describe one);
  the `GET` operations list 200 and 403 alone.
- Incident status transitions. The statuses are documented but no transition
  graph is, so `update-incident` accepts any documented status, stamps
  `status_updated_at` on a change and sets `closed_at` only for `closed`.
- Deleting an organization or agent leaves `organization_id`/`agent_id` on
  existing incident reports and escalation `organizations` entries (the
  escalation then reports the org id with a placeholder name) — that is the
  "dropped off" path Alga has to survive, not an observed Huntress behavior.
- `Identity` entity `details` on an escalation. The schema example shows an
  `Agent` entity only (`hostname`, `platform`, `os`, `last_callback_at`);
  identity details are whatever the seeder supplies.
- `actual_usages` contents on the organization detail response: present only
  when seeded, with no modeled sub-schema.
- 501 `EmulatorUnsupportedOperation` for the documented `/v1` surface that is
  not modeled (identities, signals, reports, SIEM, remote access, invoices,
  memberships, reseller, comments, remediation writes, agent isolation,
  unwanted-access rules, known VPNs, and the `/v1/accounts/{account_id}/*`
  reseller-scoped mirrors). That is an emulator diagnostic, not a Huntress
  response.

Unverified / documentation conflicts recorded rather than resolved:

- `due_at` is a documented escalation `sort_field` with no corresponding field
  in the Escalation schema. The emulator keeps a seedable `due_at` for sorting
  and never serializes it.
- Escalation `status`: the live schema and the `status` filter both say
  `open|overdue|resolved`, but the mirrored spec's `Escalation` /
  `EscalationWithEntities` schemas say `open|sent|resolved` while its filter
  says `open|overdue|resolved`. The emulator follows the live spec; `sent` is
  rejected as a filter value.
- `type_code` and `psa_ticket_eids` (escalations and incident reports) and
  `Agent.ipv4_addresses` are in the live spec but absent from the mirror, which
  is the older snapshot. Modeled from the live spec.
- IncidentReport `status`: the model documents `sent|closed|dismissed|draft`
  while the list filter documents `sent|closed|dismissed|auto_remediating|
  deleting|partner_dismissed`. The emulator accepts the union (and Alga's
  `HuntressIncidentStatus` covers the six filter values, not `draft`).
- The docs' general status table lists both 401 ("your request could not be
  authenticated") and 403 (permissions), but no operation declares a 401. The
  emulator always answers 403, which is what the per-operation contract says.
- Whether Huntress enforces the rate limit per credential or per account IP
  pair, and what body accompanies a real 429, is not documented.

Consumer drift (open): Alga's `HuntressClient.getAccount()` reads
`GET /v1/account` **unwrapped**, while the live spec and this emulator return
`{ "account": {...} }`. Against real Huntress that leaves `accountName` and
`accountSubdomain` undefined in `rmm_integrations.settings`, which degrades the
portal deep links `buildPortalUrl` writes into tickets and the connect toast.
`ee/server/src/__tests__/integration/huntressEmulatorApiClient.integration.test.ts`
asserts the documented wrapped body and names the client fix; that assertion
flips when the client unwraps it.

## Action1

Modeled 2026-12-04 from Action1's public OpenAPI v3 document — embedded in the
Swagger UI bundle at [app.action1.com/apidocs](https://app.action1.com/apidocs/),
there is no standalone JSON or YAML URL — cross-read against the
[API documentation](https://www.action1.com/api-documentation/how-action1-api-works/),
the [product documentation](https://www.action1.com/documentation/remote-desktop/)
and Action1's own open-source HaloPSA connector
([Action1Corp/Integrations](https://github.com/Action1Corp/Integrations)).
No live Action1 account, credential or request was used; only the public
documents above. The investigation notes, including how the spec was extracted,
are in `ee/docs/plans/2026-12-04-action1-rmm-integration/SCRATCHPAD.md`.

Documented and modeled:

- `POST /api/3.0/oauth2/token` with `client_id` + `client_secret` returning
  `access_token`, `refresh_token`, `token_type: Bearer` and `expires_in` 3600.
  There are no OAuth scopes; access comes from the role on the API credential.
- The five regional origins, all under `/api/3.0`.
- `GET /organizations` → `id`, `type`, `self`, `name`, `description`, and
  nothing else.
- `GET /endpoints/managed/{orgId}` with `orgId` possibly `all`, and
  `GET …/{endpointId}`. Every documented field Alga's mapper reads, plus
  `online_status`, `update_status`, `subscription_status`, `AD_*` and
  `custom[]`.
- `missing_updates` and `vulnerabilities` only when `fields=*` or the named
  field is requested — the spec warns they "take a lot more time to calculate
  (sometimes 10-20x longer)".
- Offset paging: `from`/`limit` in; `items`, `total_items`, `limit`,
  `next_page`, `prev_page` out.
- `YYYY-MM-DD_HH-mm-ss` timestamps and `Yes`/`No` string booleans.
- `GET /installed-software/{orgId}/data/{endpointId}` returning rows keyed by
  display names with spaces (`Name`, `Vendor`, `Version`, `Install Type`,
  `Platform`, `Update Status`, `Install Location`, `Installed For`,
  `Install Date`).
- `POST /endpoints/managed/{orgId}/{endpointId}/remote-sessions` with
  `connection_type: "assistance"`, then polling
  `GET …/remote-sessions/{sessionId}` "until 'connected' = 'yes'", and the
  `remote_session` URL in the spec's documented
  `https://remote.action1.com/remote?id=<enterprise>~<endpoint>~<session>` form.
  Windows only: "Mac and Linux endpoints are currently not supported".
- `POST /automations/instances/{orgId}` and Endpoint Takeover Prevention
  refusing an unsigned body.
- The recommendation to stay "below 30 requests per minute per Action1
  Enterprise … counted across all API endpoints", answered with 429 carrying
  `details.retry_after`.
- That the API has **no** alert resource, no alert history and no webhooks:
  the word "webhook" does not occur in the spec, the API documentation or the
  2023–November 2026 release notes.

Emulator choices, not confirmed against Action1:

- The JSON body of an error. The emulator answers `{ message, code?, details? }`;
  only the 429's `details.retry_after` is documented.
- Accepting both form and JSON encodings on the token grant. The
  authentication page shows form encoding, the spec declares JSON, and
  PSAction1 posts JSON; which a live tenant takes is unverified, so the
  emulator takes either and Alga tries form then JSON.
- Token opacity and lifetime handling. Real tokens are JWTs; the emulator's are
  opaque strings, and `tokenTtlSeconds` is an emulator control with no vendor
  counterpart — it exists so a consumer's refresh-before-expiry margin can be
  exercised without moving the clock.
- `expires_in` recomputed from the virtual clock rather than fixed at 3600.
- The maximum `limit`: 200, with an out-of-range value answered 400. Action1
  documents neither the maximum nor a rejection; PSAction1 caps at 200 and
  Action1's Halo connector asks for 100. Because the real cap is unknown, the
  `maxPageSize` control serves a page shorter than the requested `limit`, and
  the envelope's `limit` then reports the size actually served — what a real
  response echoes in that case is undocumented too.
- `prev_page` presence rules, and the exact `next_page` URL shape. The envelope
  is documented; the link contents are the emulator's.
- `online_status` thresholds applied as `SUCCESS` ≤ 7 days, `WARNING` 8–30,
  `ERROR` > 30 against `last_seen`. The thresholds are documented; deriving the
  field from `last_seen` is the emulator's model.
- The timezone of `YYYY-MM-DD_HH-mm-ss`. Not stated anywhere; the emulator
  emits UTC, which is also what Alga parses.
- Two polls before a remote session reports `connected: yes`, and a 404 for an
  unknown session id. The poll-until-connected loop is documented; the number
  of polls is not.
- `409`/`400` semantics around remote sessions on a Mac or Linux endpoint. The
  product documentation says they are unsupported; the status is the
  emulator's.
- The ETP refusal shape (`403` with `code: ETP_SIGNATURE_REQUIRED`). ETP is
  documented as blocking unsigned automation, script, data-source and
  package-version writes; the response body is not.
- Removing an organization also removing its endpoints, and a removed endpoint
  simply vanishing from the listing. Both are the "customer left" and "agent
  uninstalled" paths a consumer must survive, not observed Action1 behaviour.
- `501 EmulatorUnsupportedOperation` for the 90-odd documented v3 paths that
  are not modeled (updates, vulnerabilities, groups, reports, audit events,
  endpoint PATCH/DELETE, and the whole `/api/4.0` surface). That is an emulator
  diagnostic, not an Action1 response.

Unverified / open:

- Whether `GET /endpoints/managed/all` really returns every organization's
  endpoints with `organization_id` populated. The emulator says yes; Alga
  falls back to one walk per organization when a real response does not.
- Where 429 actually starts, and whether the limit is enforced per credential
  or per enterprise. The emulator's ceiling is a configurable control.
- Whether the `remote_session` URL opens for a technician who is not signed in
  to the Action1 console, and whether ETP demands a signature for a session.
  Both are why Alga ships a console deep-link fallback.
- `current_ip` in the remote-session request: documented as a field, undocumented
  as a meaning. The emulator stores and echoes whatever it is sent.
- The disagreement between the docs page (`missing_critical_updates`,
  `missing_other_updates`) and the spec (`missing_updates.{critical,other}`).
  The emulator follows the spec, which is what Alga parses.

## Salesbuildr

Modeled 2026-12-17 and 2026-12-24 from the OpenAPI 3 document embedded in
[portal.salesbuildr.com/public-api](https://portal.salesbuildr.com/public-api) and from
its [webhook page](https://portal.salesbuildr.com/public-api/webhooks).
No live account, key or request was used.

Documented and modeled:

- The `api-key` header, and 500 requests per 10 minutes with `X-RateLimit-Limit`,
  `X-RateLimit-Remaining`, `X-RateLimit-Reset` and, on a 429, `Retry-After`.
- `GET` lists with `query`, `filters`, `sort`, `size` and `from`; `{ results, total }`
  for products and an array for contacts.
- Upsert by external identifier, update by id, and reading either way, for companies,
  contacts and products. Required fields are enforced.
- `POST /product/batch` up to 100, `PUT /product/{id}/inventory`, `GET /category`.
- The company `number` is accepted and never returned.
- Opportunities: list as `{ results, total }`, read, create and update by id and by
  external identifier, `POST /opportunity/ext/{id}/win` and `/lose` with an empty 201.
- `GET /quote/approved` with an `approvedAt` range as a bare array, `GET /quote/{id}`,
  amounts in `tenantCurrency`.
- `PUT /sync-state/{entityType}/{id}` for `quote` and `product`, with all three fields
  required.
- Webhooks: `event`, `eventId`, `timestamp`, `data` and `metadata`, custom headers, no
  signature, any 2xx accepted, 3 retries with exponential backoff from 2 seconds and a
  10 second timeout. `opportunity.status_changed` carries the old and new `statusId`.

Emulator choices, not confirmed against Salesbuildr:

- The company list as an array. The document types it as one company;
  `companyListShape` switches to `{ results, total }`.
- An empty body for contact writes, which the document leaves undescribed
  (`contactWritesReturnBody` switches it).
- Our identifier under `public-api` in `externalIdentifiers`, from the product
  example, and a 409 when another record already holds it.
- `X-RateLimit-Reset` as seconds from now.
- Refusing unknown fields and incomplete addresses with 400, and refusing a whole
  batch for one bad product.
- `deleted` set on a contact whose `isActive` was written `false`.
- Error bodies shaped `{ statusCode, message }`.
- `statusId` values `open`, `won` and `lost`. The document shows them only as examples.
- `ordered` as the status of an ordered quote, which stays in the approved list
  (`orderedStatus` renames it).
- An opportunity update keeps the fields it leaves out (`opportunityWritesClearOmitted`
  clears them), and written revenue is ignored while `useQuoteTotals` is set.
- Win and lose answer 400 for an opportunity that is closed already
  (`closedOpportunityWinLose` lets the write through).
- `sync-state` answers 404 for an unknown record and is left out of the rate limit.
- Lines of a quote are left out of the approved list, because the document allows both
  the summary and the full form there.
- Changes made through the API send events, like changes made in the portal.
- Retries wait 2, 4 and 8 seconds.

## Avalara AvaTax

Modeled 2026-12-29 from Avalara's
[sales tax integration guide](https://developer.avalara.com/) and the types and
endpoint notes in its published JavaScript SDK (`avatax` 26.12.1).
No live account, key or request was used.

Documented and modeled:

- HTTP Basic with the account ID and license key. `GET /utilities/ping` answers 200
  for any credentials and reports `authenticated`.
- `GET /companies`, `/definitions/taxcodes` and `/definitions/entityusecodes` with
  `$filter`, `$top` and `$skip`, and at most 1,000 rows a page.
- `/addresses/resolve` for the United States and Canada.
- `POST /transactions/create` and `/transactions/createoradjust`, and `GET`, `commit`,
  `uncommit`, `void`, `adjust` and `refund` by company code, code and `documentType`.
- `SalesOrder` when `type` is left out, and order types that are never recorded.
- A code is unique per company and document type. Creating over a committed code is an
  error, `createoradjust` replaces it, and the old version stays as `Adjusted`.
- Locked documents cannot be voided, uncommitted or adjusted.
- `$include`, which leaves lines out unless asked for, and the URL escapes for
  `/`, `+`, `?`, `%` and `#` in codes.
- Avalara's worked examples: the discount spread (28.57 and 21.43), the resale
  exemption, and the return of -13.50 on -225 in Washington DC.

Emulator choices, not confirmed against Avalara:

- **Every rate.** The tables are invented and say nothing about real tax. Tax follows
  `shipTo` alone; there is no origin sourcing, threshold, cap or tax holiday.
- Each jurisdiction rounded to the cent, half away from zero, per line.
- Error messages, the error code for each refusal, and 400 for everything that is not
  401 or 404. Avalara documents the codes, not when each one is sent.
- `totalAmount` after the discount, and `lineAmount` before it.
- Creating over an uncommitted or voided code succeeds. Committing twice succeeds.
- An unknown entity use code is accepted and exempts nothing. Any `exemptionNo` exempts.
- `refund` always uses the original tax date, whatever `useTaxDateOverride` says.
- Address validation uppercases what it was sent. It cannot find postal code `00000`.

Not modeled, answered with 501: `TaxOnly` refunds, refunds of a document with a
discount or a tax amount override, tax-included lines, line overrides, exemption
overrides, `$orderBy`, other filter operators, `$include=ForceTimeout` and every
other endpoint. Use the host's `transport:latency` fault to test timeouts.
