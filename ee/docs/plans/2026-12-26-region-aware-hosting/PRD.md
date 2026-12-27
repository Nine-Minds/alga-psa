# PRD: Run hosted Alga in more than one region

- Slug: `region-aware-hosting`
- Date: `2026-12-26`
- Status: Approved, built in three pull requests

## Problem

Hosted Alga runs at `algapsa.com`, and some code assumes that is the only hosted address. The same image will also run at `eu.algapsa.com` in Frankfurt. Three things stop it working there correctly:

1. **Addresses.** Some code compares against `algapsa.com` or falls back to it. In the EU, extensions would open but could not talk to Alga, and a missing setting would send EU mailbox notifications to the US.
2. **PostHog.** The US address and project key are compiled in. EU usage data would go to the US.
3. **Vault.** Alga reads a fixed `VAULT_TOKEN` at startup. Frankfurt's Vault only issues tokens that last at most 24 hours, so a running server would lose its secrets within a day.

## Goals

- One image runs in both regions. Every difference is a runtime setting.
- A missing address setting fails with a clear error instead of using the other region.
- US behaviour does not change.

## Non-goals

These are on the EU map but nothing needs them for the first EU deployment. Each ships with the work that first uses it.

| Deferred | Ships with | Why |
|---|---|---|
| `REGION`, `PEER_REGIONS` | Connecting the regions (Stripe events, wrong-region sign-in) | No code would read them yet. |
| Blocking a tenant that is moving | The tenant move workflow | Nothing sets the hold yet. Design notes are below. |
| EU server in the OpenAPI file | EU launch | It would advertise an address that returns 404 today. |
| Installing extensions without Knative | Its own task, already proposed | Independent of this work. |
| Mobile app choosing a host | Mobile work on the map | Separate release. |

## Change 1: addresses

### What changes

| Where | Today | Change |
|---|---|---|
| `packages/product-extensions/ee/ExtensionIframe.tsx:115` | Only accepts `apps.algapsa.com` and its subdomains | The server page passes in `EXT_DOMAIN_ROOT` and the component accepts only that root. |
| `server/.../auth/microsoft/callback/route.ts:472` | Detects hosted by comparing with `https://algapsa.com` | Remove the check. Both start routes put the redirect address in the sign-in state, and the callback uses that first. |
| `ee/packages/calendar/.../microsoft/calendar/callback/route.ts:257` | Same check | Remove it. The start of the flow and the Google callback already pass `hosted: false`. |
| `shared/services/email/webhookBaseUrl.ts:18` and 5 callers of `getWebhookBaseUrl(undefined, 'https://algapsa.com')` | Fall back to the US address | Use one shared resolver with no hosted fallback. |
| `computeCanonicalHost`, 3 copies (`client-portal`, `tenancy`, `server`) | Fall back to `portal.algapsa.com` | One copy with no hosted fallback. |
| `server/.../public/appointment-request/route.ts:304` | Falls back to `app.algapsa.com` | Use the shared resolver. |
| `SdkGeneratorService.ts`, `DocumentationService.ts` | Examples and SDK default show `algapsa.com` | Show the address of the server that generated them. |
| Mail reading in `email-service`, and custom portal links in `workflow-worker` | Relied on the fallback: neither service has an address setting in production | Neither needs an address any more. |
| `helm/templates/deployment.yaml` | No way to set `RESEND_DEFAULT_REGION` or `POSTHOG_*` | Add `extraEnv`, which the other three charts already have. |

### Shared resolver

The app address, webhook address and portal domain are worked out separately in several places. They become one module in `packages/core` that reads the existing settings in their existing order. In development it still uses the ngrok address or `localhost`. In production, a missing address throws an error naming the setting.

### Left alone on purpose

- Calendar invite IDs ending in `@algapsa.com`. Changing them would break updates to invites already sent.
- Schema IDs under `spec.algapsa.com`, support addresses and the privacy policy link.
- `www.algapsa.com` to `algapsa.com` rewriting for Microsoft notifications.
- `getTenantBrandingByDomain`, which the map lists but is already fixed.

## Change 2: PostHog

- Add `POSTHOG_HOST`, `POSTHOG_UI_HOST` and `POSTHOG_KEY`, defaulting to today's US values.
- **The key matters as much as the host.** PostHog's US and EU clouds are separate, so the EU needs its own project and key.
- A host without a key turns PostHog off and logs an error. Sending one region's key to the other would only lose data.
- Read the settings in one place. Today they are repeated in `packages/analytics`, `server/src/config` and `packages/core/src/lib/featureFlagRuntime.ts`.
- The root layout passes the values to the browser. `NEXT_PUBLIC_*` settings are fixed when the image is built, so they can't differ between regions.
- Remove the `/ingest` rewrites in `server/next.config.mjs`. They are also fixed at build time, and nothing in the repo calls them. A full day of production traffic had no requests to them.

**Flags.** The EU project starts empty. Flags such as `release-v2-0-feature` need creating there, or the features behind them use their code defaults, which are mostly off. That is a launch task, not code.

## Change 3: Vault tokens that expire

- Add `VAULT_TOKEN_FILE`. Alga reads the token from that file on each Vault call, so a renewed token is picked up without a restart. `VAULT_TOKEN` keeps working and the US does not change.
- The Vault agent already runs beside the server and the background worker. One annotation (`vaultAgent.injectToken` in our charts) makes it write a token to `/vault/secrets/token` and keep it current.
- One function supplies the token to every user: `VaultSecretProvider`, `secretProvider.ts`, `criticalEnvValidation.ts`, `credentials/encryption.ts` and `extensions/installConfig.ts`.
- **Stored passwords:** `credentials/encryption.ts` switches to a different encryption method when it finds no token. With `VAULT_TOKEN_FILE` set, a missing or empty file must be an error, never a switch.
- **Extension secrets:** `extensions/installConfig.ts` stores secrets unencrypted when Vault encryption fails, and drops saved ones it can't read. A missing token file must stop the save instead.

### Matching changes in `nm-kube-config`

- `email-service` needs the Vault agent, plus its own Frankfurt role. It reads Vault, but runs as service account `email-service`, and the `alga-psa` role only accepts `default`.
- The background worker needs nothing extra. The live US worker runs as `temporal-worker` and its agent reads only the two paths Frankfurt already allows. This settles map item `n2e`.
- `temporal-worker` has two charts, one in each repo. The live US worker matches the one in `nm-kube-config`. Decide which one the EU uses before changing either.

## Design notes for the tenant move hold

Recorded here because the map's version would not work as written.

- **Not in `middleware.ts`.** It cannot query the database.
- **Sign-in and open sessions** both pass through `UserSession.getRejectionReason`. One check there covers MSP and portal users. API keys are already refused for a suspended tenant.
- **The existing suspension would lose data.** It was built for cancelled tenants:

| Incoming work | Suspended tenant today | Moving tenant needs |
|---|---|---|
| Custom inbound webhooks | 503, sender retries | Same |
| RMM webhooks (NinjaOne, Level, Datto, Tactical RMM) | 200, then dropped | 503 |
| Workflow events | Acknowledged, then dropped | Held or finished before the freeze |
| Background jobs | Marked successful, then skipped | Held or finished before the freeze |
| Outgoing webhooks | Dropped | Held |

- `isTenantSuspended` treats a failed lookup as "not suspended". That is unsafe during a copy, so the move needs its own check that data has stopped changing.

## Pro and CE

- Address and PostHog settings apply to every edition and stay outside `ee/`.
- Extension and credential changes stay in the `ee` files they already live in.
- CE tests: an install with only `NEXTAUTH_URL` set still builds webhook and portal addresses, and PostHog defaults are unchanged.

## Rollout

1. Three pull requests, one per change. They do not depend on each other.
2. Release to the US through the normal pipeline with no new settings.
3. Confirm the US is unchanged: extension loads, Microsoft mailbox and calendar connect, PostHog receives events, secrets read and write.
4. The EU values files then set the new settings.

## Risks

- **An install relying on the `algapsa.com` fallback** will now see an error. The fallback never worked for anyone but the hosted US service, and `NEXTAUTH_URL` is already a required setting.
- **The browser's PostHog settings** move from the bundle to the page. A mistake would stop US analytics, so step 3 checks it.

## Done when

- The same image, given EU settings, builds only `eu.algapsa.com` addresses, sends PostHog data only to the EU project, and keeps reading Vault after its token has been replaced.
- With no new settings, all of these match today's US behaviour.
- A test fails if runtime code adds a new comparison with, or fallback to, `algapsa.com`.
