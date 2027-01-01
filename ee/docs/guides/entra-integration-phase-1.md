# Microsoft Entra Integration (EE) — Phase 1 Setup and Usage

## Scope

This guide documents Enterprise Edition Phase 1 of Microsoft Entra integration:

- Partner-level connection (`direct` Microsoft OAuth or `cipp` API client).
- Managed tenant discovery and tenant-to-client mapping.
- Initial/manual/recurring contact sync through Temporal workflows.
- Additive, non-destructive sync behavior.

All user-visible Entra surfaces are feature-flag gated.

## Prerequisites

- Edition: `NEXT_PUBLIC_EDITION=enterprise`
- Subscription tier: Pro
- Internal MSP user account (client portal users are denied)
- RBAC:
  - View endpoints/actions: `system_settings.read`
  - Connect/map/sync/resolve endpoints/actions: `system_settings.update`

For the `direct` connection type, Microsoft-side prerequisites also apply:

- The MSP's partner tenant must be onboarded to **Microsoft 365 Lighthouse** with active
  **GDAP** relationships to its customer tenants. The integration reads the managed tenant
  list from the Lighthouse `managedTenants` Graph API; a partner tenant without Lighthouse
  gets an empty or failing tenant list no matter how the OAuth app is configured.
- The person clicking through the connect flow must be able to grant **admin consent** in
  the MSP tenant: `ManagedTenants.Read.All` and `Directory.Read.All` are admin-consent
  scopes, so a non-admin hits Microsoft's "needs admin approval" screen.
- The `managedTenants` API is a **beta** Graph API (`https://graph.microsoft.com/beta`);
  it does not exist on v1.0. Alga targets the beta endpoint for these calls and v1.0 for
  everything else — a version regression fails every Direct connect with a Graph 400.

## Connection Path Decision Guide

Choose one connection type per tenant:

1. `direct` (Microsoft OAuth)
- Use this when you want first-party delegated auth directly against Microsoft Graph.
- Requires Microsoft OAuth app credentials (tenant secret, env, or app secret fallback).
- Best when you control OAuth app registration and consent flow.

2. `cipp` (CIPP API)
- Available on Pro. No feature flag is involved.
- Uses the CIPP API for managed tenant and user enumeration, authenticated with a **CIPP API
  client** (an Entra app created in CIPP under **Integrations > CIPP-API**).
- The operator supplies four values from that page, using the dialog's labels: **API URL** (the
  CIPP-API function app host, for example `my-cipp-api.azurewebsites.net`, shown by CIPP ending in
  `/api`; not the CIPP frontend an operator signs into), **Application (client) ID**, **Client
  secret** (CIPP shows it only once, when the client is saved to Azure) and **Tenant ID**.
- Alga mints and refreshes the access token itself: it runs the OAuth client-credentials grant
  against the Tenant ID's directory (scope `api://<client id>/.default`) and re-mints before expiry
  and after a 401. Minted tokens are cached in process memory only and are never written to the
  secret provider.
- CIPP no longer issues static API keys. A connection that still uses one (`entra_cipp_api_token`)
  is a **deprecated legacy path**: it keeps working, and the dialog offers it only behind
  "Use a legacy API key instead". New connections should use an API client.
- If the API client uses **Allowed IP Ranges**, Alga's egress IPs must be listed; if it uses a
  **Custom Role**, the role must allow `listtenants`, `listusers`, `listgroups`, `listusergroups`
  and `ListMailboxes`.
- Best when your MSP already uses CIPP and wants to reuse that API boundary.

Switching connection types automatically clears stale credentials for the previous type.

Both connect paths validate before they persist. The CIPP dialog tests the candidate credential
(mint a token, read the tenant list, then read users for the first tenant) and keeps **Connect** disabled until that test passes; the Direct OAuth callback
probes Microsoft Graph with the freshly exchanged token before writing anything, so a sign-in that
completes without admin consent leaves no connection record at all. A failed connect never disturbs
a connection the tenant already had.

## Required Secret Names

Entra secret constants are defined in `ee/server/src/lib/integrations/entra/secrets.ts`.

Shared Microsoft credential keys:

- `microsoft_client_id`
- `microsoft_client_secret`
- `microsoft_tenant_id`

Direct Entra token keys:

- `entra_direct_access_token`
- `entra_direct_refresh_token`
- `entra_direct_token_expires_at`
- `entra_direct_partner_tenant_id`
- `entra_direct_token_scope`

CIPP keys (defined in `ENTRA_CIPP_SECRET_KEYS`, stored per tenant by `cippSecretStore.ts`):

- `entra_cipp_auth_type`: `api_client` or `legacy_api_token`. A missing value means a connection
  saved before API clients existed, and is read as legacy; no migration is needed.
- `entra_cipp_base_url`: the CIPP-API host without the trailing `/api` (the dialog accepts either).
- `entra_cipp_client_id`: the API client's Application (client) ID.
- `entra_cipp_client_secret`: the API client's secret.
- `entra_cipp_directory_id`: the Tenant ID (directory) that hosts the client; the dialog's
  **Tenant ID** field.
- `entra_cipp_api_token`: **deprecated** legacy static API key. Read only for connections created
  before API clients; new connections never write it.

Saving one shape deletes the other's keys, so a tenant never holds a stale credential of the
other kind. Disconnect deletes every CIPP key, including the client secret.

Reconnecting: on a legacy connection the Connection details show a warning badge and the notice
"This connection uses a legacy CIPP API key. It keeps syncing unchanged. Reconnect to switch to a
CIPP API client." with a **Reconnect** button (in the setup wizard and the console's Connection
tab). On an API-client connection, **Rotate credential** on the console's Connection tab opens the
same dialog, titled **Reconnect CIPP**, with the API URL, Application (client) ID and Tenant ID
prefilled; the operator re-enters the Client secret. For a legacy connection the dialog opens in the API-client shape with the API URL filled
in; the operator enters the client ID, secret and Tenant ID. The legacy key keeps working until
the new client passes a test and is saved; saving replaces the legacy key and connection row with
the API client. If the API-client test or the swap fails, the legacy key is left (or put back) as it was.

Secret provider compatibility:

- All Entra credentials/tokens are resolved through `getSecretProviderInstance()`.
- Tenant secrets support env/filesystem/vault provider chains (no plaintext token storage requirement in DB).

## Credential Resolution Order (Direct)

For direct Microsoft OAuth credentials, resolution order is:

1. Tenant secrets (`microsoft_client_id` + `microsoft_client_secret`, optional `microsoft_tenant_id`)
2. Environment variables (`MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT_ID`)
3. App secrets (`MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT_ID`)

## Azure App Registration Requirements (Direct)

Whichever slot the credentials come from, the Azure app registration they name must have:

- **Redirect URI** (Web platform): `https://<your-host>/api/auth/microsoft/entra/callback`.
  The URI is built from `NEXT_PUBLIC_BASE_URL`/`NEXTAUTH_URL`, and Microsoft rejects any
  URI not registered — the operator sees `AADSTS50011` after consenting.
- **Multi-tenant sign-in** (supported account types: *Accounts in any organizational
  directory*). Per-client sync mints tokens against each managed tenant's authority; a
  single-tenant registration can never do that, and every sync fails with
  `invalid_grant`/`AADSTS700016` no matter what else is configured. Entra Direct always
  signs in through the `common` authority, so a single-tenant app is rejected at connect
  time with `AADSTS50194`. AlgaPSA shows a message that asks you to make the app
  multi-tenant. A multi-tenant app is recommended for every Microsoft integration.
  Email and calendar also support a single-tenant app when its directory ID is on the
  Microsoft profile. If you run a single-tenant app for those, register a separate
  multi-tenant app for Entra.
- **Delegated Microsoft Graph permissions** (from
  `ee/server/src/lib/integrations/entra/auth/directScopes.ts`): `User.Read`,
  `ManagedTenants.Read.All`, `Directory.Read.All`, plus `offline_access`. Grant admin
  consent for the two admin-consent scopes.

### Per-Client Tenant Access (GDAP Reads)

Discovery and sync use the same grant differently, and their prerequisites differ:

- **Discovery** (`/beta/tenantRelationships/managedTenants/tenants`) runs against the
  **partner** tenant. Home-tenant consent for `ManagedTenants.Read.All` is enough.
- **Per-client sync and preflight** (`/v1.0/users`), and group scoping (`/v1.0/groups`,
  `checkMemberGroups`), run against the **managed tenant**: the stored refresh token is
  redeemed against `login.microsoftonline.com/<managed-tenant>/oauth2/v2.0/token`
  (`refreshEntraDirectAccessTokenForTenant`), and that redemption only succeeds when the
  managed tenant has admitted the app — admin consent granted there, by the client's own
  Global Administrator or via a GDAP role that permits tenant-wide consent:
  `https://login.microsoftonline.com/<managed-tenant-id-or-domain>/adminconsent?client_id=<app-id>`.

So "mapping works but sync never does" is the expected symptom of a missing per-client
consent, not a product fault. The AADSTS code is surfaced in run history, preflight, and
the Diagnostics dialog; **Diagnostics → Consolidated AADSTS remedy table** below is the
single authoritative remedy table for every Entra OAuth/Graph failure.

One app registration is often shared across every Alga Microsoft integration. Each flow
has its own callback, and Microsoft validates them independently, so a shared app must
register **all** of the callbacks it will serve:

| Callback path | Used by |
| --- | --- |
| `/api/auth/microsoft/callback` | Email mailbox OAuth |
| `/api/auth/microsoft/email-setup/callback` | M365 email provider setup wizard |
| `/api/auth/microsoft/calendar/callback` | Calendar integration |
| `/api/auth/microsoft/entra/callback` | Entra Identity direct connect |

(The `/api/email/webhooks/microsoft` and `/api/calendar/webhooks/microsoft` paths are
Graph change-notification webhooks, not OAuth redirects — they do not belong in the
redirect URI list.)

## Feature Flags (Phase 1)

## Per managed tenant user import filters

Open **Settings → Integrations → Entra → Clients** and expand a mapped managed tenant to edit its
import filter. You can limit imports to licensed members, include or exclude security-group members,
and add regular-expression exclusions. Group inclusion uses transitive membership with Direct Graph;
CIPP currently checks the membership data returned by its user-group endpoint, which may be direct
membership only.

Filters are stored as per-managed-tenant overrides over tenant defaults. New settings are empty, so
existing imports keep their current scope until you save a filter. Deactivating linked contacts that
fall outside a filter is opt-in. Review the preflight before enabling it. A safety brake skips
deactivation when a filter excludes every enabled user in a tenant that already has linked contacts.
Contacts re-entering scope are reactivated only when the filter previously deactivated them.

Shared mailboxes are not reliably identifiable in the current Graph/CIPP user records. Their
Exchange recipient type requires additional Exchange data, and contacts do not have a service-contact
type. Do not use display-name patterns as a mailbox classifier.

## Feature Flags (Phase 1)

Remaining flag:

- `entra-integration-client-sync-action`

Retired flags. `entra-integration-ui` (the master gate), `entra-integration-field-sync`,
`entra-integration-ambiguous-queue` and `entra-integration-cipp` no longer exist. Access to
the Entra surface is edition + tier + RBAC only:

```
EE edition  +  assertTierAccess(TIER_FEATURES.ENTRA_SYNC)  [Pro+]  +  system_settings read/update
```

A tenant that fails the check gets the tier 403 from the API routes and an upgrade notice
on the route — there is no "disabled" 404 any more. Field rules and the review queue
render for every tenant that can reach the screen.

The CIPP connection option follows the same rule. Only the tenant's tier controls it
(`TIER_FEATURES.CIPP`, Pro). Tenants on Pro see CIPP next to Direct in the setup chooser
and the console. Tenants below Pro see Direct only.

Create/check default Phase 1 flag definitions through platform feature flag API:

```bash
curl -X POST \
  "$BASE_URL/api/v1/platform-feature-flags" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $MASTER_TENANT_API_KEY" \
  -d '{"__action":"ensure_entra_phase1_flags"}'
```

Enable tenant targeting for a flag:

```bash
curl -X POST \
  "$BASE_URL/api/v1/platform-feature-flags/$FLAG_ID/tenants" \
  -H "Content-Type: application/json" \
  -H "x-api-key: $MASTER_TENANT_API_KEY" \
  -d '{"__action":"add","tenantId":"TENANT_UUID"}'
```

## Setup Workflow (Wizard)

The settings wizard follows four explicit write-gated steps:

1. Connect
- Read the pre-consent disclosure: the exact Graph scopes with plain-English glosses, and the
  contact-effect contract (matched by email within the mapped client; unmatched become new
  contacts; existing fields are not overwritten unless enabled; nothing is ever deleted). It can be
  copied for a change record.
- Choose `direct` or `cipp` from the connection chooser, which states each option's prerequisites.
- For direct: confirm the interstitial (a Global Administrator must consent; the connection then
  runs as a service principal), complete OAuth, and the callback validates before persisting.
- For CIPP: choose the CIPP card in the connection chooser and press **Set up CIPP connection**, which opens the **Connect CIPP** dialog. In CIPP open **Integrations > CIPP-API**, create the client, enable it and Save to
  Azure; then enter **API URL**, **Application (client) ID**, **Client secret** and **Tenant ID**,
  press **Test connection**, then **Connect**. The Tenant ID can take 5 to 15 minutes to appear in CIPP after
  the first save.

2. Discover Tenants
- Run discovery to populate managed Entra tenants.

3. Map Tenants to Clients
- Review `auto-matched`, `needs review`, and skipped rows.
- Confirm mappings explicitly (no hidden writes during preview).
- Importing a discovered tenant as a new client is confirmed, with a warning listing
  similarly-named existing clients.

4. Initial Sync
- Run initial sync once at least one mapping is confirmed.

## Sync Behavior and Safety Rules

Default behavior is additive/linking, not destructive:

- Email-normalized match links to existing contacts.
- No match creates new contact under mapped client.
- Multiple plausible matches queue reconciliation items.
- Name-only similarity does not auto-link.
- Sync never deletes contacts.
- Disabled/deleted upstream Entra users mark linked contacts inactive, and only while the
  `markInactiveWhenDisabled` rule is on. It defaults on (this was previously unconditional), and
  turning it off means a disabled Microsoft account leaves its contact alone.
- Contacts carry their provenance: the contact record shows that a directory maintains it, its
  sign-in name and last sync, and an inactive contact says whether the Microsoft account was
  disabled or deleted rather than leaving "Inactive" unexplained.

Field overwrite controls:

- Only fields enabled in `entra_sync_settings.field_sync_config` may overwrite local contact values.
- If a field toggle is off, local value remains authoritative.
- All overwrite rules default to off, and are visible to every tenant that can reach the screen
  (they used to be hidden behind a default-off feature flag).
- Editing a contact field that an enabled rule syncs warns inline, so the edit is not silently
  reverted by the next run.

## Manual Sync Paths

- Console header: `Sync now` starts the all-tenant workflow.
- Console → Clients: per-client preview and sync.
- Client details: `Sync Entra Now` starts the single-client workflow for a mapped client. Shown
  only to users who hold `system_settings:update`, which is what the server enforces.
- The setup wizard's last step is a pilot: preview one client, sync that one client, and the
  remaining clients unlock only once its run has completed.

All sync execution paths run via Temporal workflows and persist run + per-tenant results.

## After Setup: the Operations Console

Once one real sync has completed, the Entra route switches from the setup wizard to the
operations console and never switches back — a connection that later breaks is an attention item,
not a return to onboarding. Its tabs carry `?tab=` deep links:

- **Overview** — the attention list (broken connection, failing clients grouped by that one root
  cause, review-queue backlog, never-synced clients, automatic sync off), the last real sync, and
  schedule/connection/mapping state.
- **Sync & schedule** — automatic sync on/off and cadence. Writes `entra_sync_settings` and
  reconciles the tenant's Temporal schedule immediately. Automatic sync defaults to **off**.
- **Clients** — search, state filters, and per-client preview / sync / unlink.
- **Field rules** — the overwrite rules (all default off) and the named
  "mark contacts inactive when the Microsoft account is disabled" rule (defaults on, preserving
  the previous unconditional behaviour). "Preview effect" runs a preflight with the pending rules.
- **Review queue** — ambiguous matches, resolvable to an existing contact, to a new contact, or
  dismissed. A dismissal is recorded with actor, time and reason, and the identity is not queued
  again.
- **History** — filters by trigger and failures, pagination, CSV export, and runs identified by
  **client name** rather than Microsoft tenant GUID. Preflights appear labelled as previews.
- **Connection** — test, rotate the credential in place, export the connection record, disconnect
  (confirmed), and the tenant mapping table.

## Preflight (Preview Before Writing)

`POST /api/integrations/entra/sync/preflight` classifies every identity in one mapped client —
create / link / needs decision / mark inactive / no change — and writes nothing but an audit row
with `is_dry_run = true`. It runs the real reconciliation with writes disabled rather than a
parallel implementation, so its counts are the counts the following sync reports on unchanged
data. Dry runs are excluded from every health aggregate and from the setup→console switch.

## Notifications

Runs notify tenant admins when the sync needs a person: identities landing in the review queue,
and repeated failure (the second consecutive failed or partial run — one failed run is usually
transient). An optional per-run digest is off by default. Stored in
`entra_sync_settings.notification_config`.

## Diagnostics

Before your first sync, select **Run diagnostics** in the setup wizard once your
connection is saved. The action is available on **Connect**, **Find tenants**,
**Match to clients**, and **Preview & pilot**. If a preview fails, you can also
open diagnostics directly from the error. After your first sync, use **Run
diagnostics** in the console's **Connection** tab or the **Overview** attention
list. Both entry points require permission to read system settings.

Diagnostics are **on demand only**:
there is no scheduler, alert, history table, or feature flag. They are **read-only** — the
only write any check can make is the same refreshed-token persistence the sync path already
performs, and no check calls `updateEntraConnectionValidation`, writes discovery or
mappings, upserts settings, or touches Temporal schedules/workflows. Diagnostics never
query Graph `/applications` or request `Application.Read.All`; expected app-registration
values are shown for manual comparison.

Two explicit run scopes:

- **Connection diagnostics** — Alga readiness, partner authentication, discovery, and sync
  history. It performs no per-client fan-out.
- **Selected-client diagnostics** — one bounded run per selected mapped client, at most
  three clients in flight, delivered incrementally through an authenticated, expiring
  continuation. Omitting the selection runs every confirmed mapping; an explicit empty
  selection runs nothing; selected ids are validated against the authenticated tenant's
  mappings. More than 20 clients requires confirmation.

### Connection layers

| Layer | Checks |
| --- | --- |
| 1. Readiness | Edition/tier/RBAC; active connection row + stored validation snapshot; app-registration binding (missing binding, missing/archived profile, missing Entra capability); client secret presence and fingerprint; expected app-registration values; Temporal/schedule readiness |
| 2. Partner auth | Token-set presence; forced common-authority refresh; decoded claims and required-scope comparison; `/me` baseline |
| 3. Discovery | `managedTenants` endpoint probe (or `/organization` in self-tenant smoke mode); full paged discovery with count and up-to-ten sample; confirmed mappings versus live discovery |
| C.1–C.6 (CIPP) | In run order: `cipp_credentials_present` (CIPP credentials); `cipp_token_mint` (CIPP API token mint; API clients only, skipped for legacy API-key connections); `cipp_reachable` (CIPP API reachability); `cipp_auth` (CIPP API credential); `cipp_tenant_list` (tenant-list count/sample); `cipp_mappings_vs_list` (confirmed mappings versus the CIPP tenant list) |
| 5. Sync health | Last five runs with trigger/duration/totals; per-tenant failures of the latest real run; open reconciliation count and oldest age |

A failed prerequisite marks only its **dependent** steps `skip` with
`blocked by <step id>`; independent checks still run. A worker failure does not suppress
Graph checks, a missing binding does not suppress the informational expected values, and a
token failure does not suppress local sync-history and queue checks.

### Client layers (Direct)

| Step | Check |
| --- | --- |
| `tenant_token_mint` | Mint a managed-tenant token; the partner access token is never overwritten |
| `users_read` | `/users?$select=id&$top=1`; an empty directory is not an access failure |
| `groups_read` | `/groups?$select=id&$top=1`, classified independently of the users result |
| `entitlement_group_resolves` | Resolve the configured group (report `securityEnabled`, flag a non-security group), then a read-only `checkMemberGroups` probe for the first user |
| `user_yield_preview` | Off by default; when enabled, reuse the existing user filter to report total/included and exclusions by `account_disabled`, `missing_identity`, `service_account`, `tenant_custom_pattern` |

CIPP clients run the per-client step `per_tenant_users` as a bounded one-page read, with the same optional
yield preview.

### Support export

**Copy support bundle** and **Download JSON** serialize the same JSON-safe snapshot.
Exports are identifier-redacted by default; Graph request ids are always retained and tokens
and secrets are never present. The client table shows client and tenant **display names**;
tenant GUIDs appear only in expanded detail and the support bundle.

### Sync-off warning

Automatic sync defaults to off. When it is off, the schedule check warns rather than fails;
because disabling sync deletes the Temporal schedule, an absent schedule plus a disabled
setting is consistent and still carries the sync-off warning. Diagnostics never
reconciles, creates, deletes, or starts a schedule.

### Consolidated AADSTS remedy table

| Failure | Context | Remedy / category |
| --- | --- | --- |
| `AADSTS7000222` / `invalid_client` | Partner | Client secret expired or wrong; rotate in Azure and update the app registration in Alga. |
| `AADSTS7000222` / `invalid_client` | Customer | Same app-credential remedy; other. |
| `AADSTS700016` | Partner | App not found or single-tenant; verify the bound client id and multi-tenant configuration. |
| `AADSTS700016` | Customer | App is single-tenant or has no service principal in this tenant; other. |
| `AADSTS65001` / `consent_required` | Partner | Grant partner-tenant admin consent, then reconnect. |
| `AADSTS65001` / `consent_required` | Customer | App is not consented here; **reconnecting the partner will not help**. Grant consent in the customer tenant (`https://login.microsoftonline.com/<entraTenantId>/adminconsent?client_id=<boundAppClientId>`); need consent. |
| `AADSTS50076` / `AADSTS50079` | Both | Conditional Access requires MFA or a compliant device for the account; conditional access. |
| `AADSTS70000` / generic `invalid_grant` | Partner | Refresh token revoked or expired; reconnect. |
| `AADSTS70000` / generic `invalid_grant` | Customer | Reconnect the expired/revoked grant unless a more specific code is present; other. |
| `AADSTS90002` | Both | Tenant not found; verify the tenant configuration/mapping; other. |
| `AADSTS50020` | Both | Connecting account is not a guest/allowed user here; verify account access; other. |
| Network failure | Both | Endpoint unreachable; DNS/TLS/timeout distinction is reported where available; other. |
| `/users` or `/groups` HTTP 403 | Customer | Consent exists but the delegated account lacks a directory-read role via GDAP (for example Directory Readers); check GDAP role assignments; missing role. |
| CIPP: "CIPP could not be reached at this URL" (`unreachable`, `html_response`, `validation_failed`) | — | DNS, refused, timeout or TLS failure on the host, or CIPP answered with a web page because the API URL lacks `/api` or points at the CIPP web UI. Copy the API URL from CIPP > Integrations > CIPP-API. |
| CIPP: "Microsoft rejected the API client's sign-in" (`token_mint_failed`, `token_scope_rejected`) | — | Token mint failed. `AADSTS7000215`/`7000222`: wrong or expired secret (use the secret Value, not its ID). `AADSTS700016`: check client ID and Tenant ID. `AADSTS90002`/`90023`: check Tenant ID. `AADSTS500011`/`70011`: run Repair Identifier URI on the client in CIPP. `AADSTS65001` and related: a Global Administrator must grant consent. |
| CIPP: "CIPP refused the access token" (`ip_blocked`, or `auth_rejected` for an API client) | — | HTTP 403 on every endpoint including `listtenants`: Alga's egress IPs are not in the client's **Allowed IP Ranges**. HTTP 401 on a fresh token: confirm the client is enabled and its Role permits the endpoints sync calls, then reconnect. |
| CIPP: "CIPP's Custom Role blocks a permission sync needs" (`role_blocked`) | — | HTTP 403 on one endpoint while others work: give the client's Custom Role access to the named endpoint (`listtenants`, `listusers`, `listgroups`, `listusergroups`, `ListMailboxes`). |
| CIPP: "CIPP rejected the API key" (`auth_rejected`, legacy connections) | — | The deprecated `entra_cipp_api_token` was rejected. Reconnect with an API client instead of rotating the key. |

Customer consent links are generated server-side from the **bound application's client id**,
never the mapped Alga client id, and never carry tokens or secrets.

## Rollout Order (Recommended)

1. Deploy schema + EE code. Entra is reachable by any Pro+ tenant with the permission,
   so the gate is tier, not a flag.
2. Ensure the remaining flag definitions exist using `ensure_entra_phase1_flags`.
3. Validate discovery and mapping quality on pilot tenants. The setup wizard's preflight
   previews contact changes for one client without writing anything, so this no longer
   requires a leap of faith.
4. Enable `entra-integration-client-sync-action` after mapping/sync operations are stable.
5. Expand tenant targeting incrementally.

Field overwrite policy is no longer a rollout step: the rules ship visible and default to
off, so a tenant that has not opted in already has the safe behaviour.
