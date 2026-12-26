# Design: NinjaOne webhook authentication (6beda96a, alga-2026-0003778)

Source: PR 4340 security review, finding f1 (critical),
`ee/server/src/app/api/webhooks/ninjaone/route.ts#POST`.
Code read at `origin/main` `0e32eb5133`.

This is the public copy. Passages marked as redacted are kept on the internal board.

## 1. Defect: confirmed, and wider than reported

The finding says legacy integrations without a secret accept unsigned webhooks.
On current main **no NinjaOne integration is authenticated, including those with a
stored secret**. Two defects combine:

1. **The secret is never read.** `rmm_integrations.settings` is `jsonb`
   (`server/migrations/20251124000001_create_rmm_integration_tables.cjs:30`), so the driver
   returns an object. `webhookHandler.ts:184` calls `JSON.parse(result.settings)` on it.
   That throws, the `catch` sets `{}`, and `webhook_secret` is always `undefined`.
   [Redacted: tracked internally.]
2. **The route fails open.** `route.ts:99-128` only checks authentication
   `if (webhookSecret)`, so defect 1 silently disables it.

Live check on the local stack, built from `0e32eb5133`. A synthetic active integration had
`settings.webhookSecret` set. Each request used an inert activity type. Fixtures were removed.

| Request | Expected | Actual |
| --- | --- | --- |
| No credentials, `?tenant=` | 401 | 200, reached the handler (`action: ignored`) |
| Wrong `X-Alga-Webhook-Secret`, `?tenant=` | 401 | 200, same |
| Wrong `X-Ninja-Signature`, no tenant | 401 | 200, same |

[Redacted: tracked internally.]

**Consequence:** adding only a "reject when the secret is missing" check would return 401 for
every tenant's webhooks. Both defects must be fixed in one change.

Related weaknesses in the same path:

- Without a tenant, the lookup searches all tenants by `organizationId` and takes `.first()`.
  The unique key is per tenant and integration, so two tenants can share an id.
- Mapping and tier checks run before authentication, so their different responses tell an
  unauthenticated caller which organizations are mapped.

### Sibling audit

The other RMM, AI gateway and alternative-payments webhook routes were checked for the same
pattern. All of them reject a request when no secret is stored, so only `ee/.../webhooks/ninjaone`
needs this fix. `server/.../webhooks/ninjaone` re-exports the EE route. The
`packages/ee` version is a CE stub that returns 404.

[Redacted: tracked internally.]

## 2. Mechanism

### How secrets are provisioned today

The OAuth callback generates 32 random bytes, stores them in `settings.webhookSecret`, and
calls `PUT /v2/webhook` with the URL `/api/webhooks/ninjaone?tenant=<uuid>` and the header
`X-Alga-Webhook-Secret`. On success it writes the secret again with `webhookRegisteredAt`.
Registration failure is only logged. Disconnect removes both settings. The UI never shows the
secret, so a manually configured webhook cannot have the right value.

### Request order after the change

1. Read the raw body and the `tenant` query parameter.
2. Load that tenant's active NinjaOne integration through `tenantDb`. No mapping lookup yet.
3. Read the secret with a parser that accepts an object or a string. Only a non-empty string
   counts as a secret.
4. Verify the header or the HMAC. Return the same `401 {"error":"Unauthorized"}` for a
   missing or malformed tenant, no integration, no secret, and wrong credentials. Log the
   specific reason on the server, never the credential values.
5. Only then parse JSON, look up the organization mapping, check the tier, and process.
   Authenticated requests for unmapped organizations still get 200.

Remove the cross-tenant discovery fallback. Every URL Alga registers has carried `?tenant=`
since registration was added. A request without it can only be manual or
forged, and a manual one cannot know the secret. `handleNinjaOneWebhook` will require the
verified context instead of doing its own lookup.

### Comparison

- `verifyWebhookRequest` and `verifyWebhookSignature` both use `timingSafeEqual` and return
  false on unequal lengths. Keep them.
- Alga's registration configures only the header. Nothing in the repo shows NinjaOne signing
  with this secret. The HMAC option stays, but always requires a stored secret.
- [Redacted: tracked internally.]

## 3. Impact on existing installations

| Installation | After the change |
| --- | --- |
| Secret stored, webhook registered | Works if NinjaOne sends the registered header |
| Secret stored, registration failed | Rejected until reconnected |
| No secret (connected before webhook secrets existed) | Rejected until reconnected |

**Main rollout risk:** nothing has yet proved that NinjaOne sends the header or that stored
secrets match. [Redacted: tracked internally.]
Check one live tenant before release (section 6).

[Redacted: tracked internally.] The production count of affected rows is
unknown:

```sql
SELECT count(*) FILTER (WHERE coalesce(settings->>'webhookSecret','') = '') AS no_secret,
       count(*) FILTER (WHERE coalesce(settings->>'webhookSecret','') <> ''
                          AND settings->>'webhookRegisteredAt' IS NULL) AS not_registered,
       count(*) AS active
FROM rmm_integrations WHERE provider = 'ninjaone' AND is_active;
```

**While webhooks are rejected:** NinjaOne alert polling is on by default, so alerts still
arrive, only later. Recurring device sync is off by default, so device changes wait for a
manual sync unless the tenant enabled it.

**Telling operators:** treat an active integration without `webhookSecret` or
`webhookRegisteredAt` as needing webhook repair, and show it in two places:

- the existing `IntegrationHealthBanner`, with a new reason `rmm_webhook_setup_required`
- the NinjaOne settings card, with a Reconnect button

Reconnecting reruns the callback, which already generates, registers and stores a secret.
Today the card offers Connect only when disconnected, so recovery means Disconnect, which
deletes the saved client ID and secret. The new Reconnect button avoids that. It must use the
integration's stored region, not the card's region selector, which is hidden while connected.
Add a release note.

**No automatic backfill is recommended,** which differs from the card's suggested fix. A
migration cannot call NinjaOne. A worker startup job could, but it would replace whatever
webhook the tenant has, and `getWebhookBaseUrl()` falls back to `NEXTAUTH_URL` and then
localhost. A misconfigured worker, or a staging copy of production data, could redirect live
webhooks. Failing closed is safe without a backfill.

## 4. Files to change

| File | Change |
| --- | --- |
| `ee/server/src/app/api/webhooks/ninjaone/route.ts` | New request order; uniform 401 |
| `ee/server/src/lib/integrations/ninjaone/webhooks/webhookHandler.ts` | Fix settings parsing; split integration and mapping lookups; remove cross-tenant lookup; require context |
| `ee/server/src/interfaces/rmm.interfaces.ts` | `webhook_setup_required` on `RmmConnectionStatus` |
| `ee/server/src/lib/actions/integrations/ninjaoneActions.ts` | Return that flag |
| `ee/server/src/components/settings/integrations/NinjaOneIntegrationSettings.tsx` | Warning and Reconnect button |
| `packages/integrations/src/actions/integrationHealthActions.ts` | New health reason, NinjaOne only |
| `packages/integrations/src/components/IntegrationHealthBanner.tsx` | Copy for the reason |
| `server/public/locales/*/msp/{core,integrations}.json` | New strings in all locales |
| Tests in section 5 | New and extended |

No schema migration. If `server/src/test/unit/product/support/readCoveragePinned.ts` or
`tenantSuspensionSurfaceGates.contract.test.ts` (T027 matches handler source text) is affected,
update it without weakening the check.

## 5. Tests, written first

**Route test against real Postgres**
(`ee/server/src/__tests__/integration/ninjaoneWebhookAuth.integration.test.ts`). It must use the
real `jsonb` column: a mock returning a JSON string would hide defect 1. Rejected cases also
assert that the asset is unchanged and no event is published.

| # | Case | Expected | On main |
| --- | --- | --- | --- |
| 1 | Secret absent, `NODE_DELETED`, no credentials | 401 | fails |
| 2 | Secret empty or not a string | 401 | fails |
| 3 | Secret stored, no credentials | 401 | fails |
| 4 | Secret stored, wrong header, then wrong HMAC | 401 | fails |
| 5 | Correct header, `NODE_DELETED` | 200, asset inactive | passes |
| 6 | Correct HMAC over the raw body | 200 | passes |
| 7 | Tenants A and B share an `organizationId`; A's secret with `?tenant=B` | 401, B unchanged | fails |
| 8 | Same setup, A's secret with `?tenant=A` | only A changes | passes |
| 9 | Tenant missing or malformed, even with a valid secret | 401 | fails |
| 10 | Unmapped organization: no credentials, then valid credentials | 401, then 200 not processed | first part fails |
| 11 | Inactive integration | 401 | fails |

Cases 5, 6 and 8 pass on main only because nothing is checked. They guard against a fix that
rejects everyone.

**Unit tests:** the health reason appears for a missing secret or registration timestamp, not
for a healthy or inactive integration or another provider. The settings card shows Reconnect
in that state.

**Runtime evidence:** repeat the section 1 requests on the rebuilt stack, plus one with the
correct header, and capture the banner and settings card.

## 6. Decisions and follow-ups for Human Review

Decisions:

1. **Recovery for affected tenants.** Recommended: banner plus Reconnect. Alternative: the
   automatic backfill suggested on the card, with the risks in section 3.
2. **Live check before release.** Recommended: confirm on one real NinjaOne tenant that the
   header arrives and matches. There is no NinjaOne emulator in the repo, so local tests
   cannot establish this. Also check how NinjaOne reacts to repeated 401 responses.
3. **Severity and disclosure.** [Redacted: tracked internally.]

Follow-ups, not in this change: [Redacted: tracked internally.]
