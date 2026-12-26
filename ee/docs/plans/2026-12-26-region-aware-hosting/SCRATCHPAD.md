# Scratchpad: region-aware hosting

From `main` at `ea04424816f`, one branch and worktree per change:

| Change | Branch | Worktree |
|---|---|---|
| Addresses, and this plan | `feature/region-aware-addresses` | `region-aware` |
| PostHog | `feature/region-aware-posthog` | `region-aware-posthog` |
| Vault tokens | `feature/region-aware-vault` | `region-aware-vault` |

## Decisions

- (2026-12-26) Defer `REGION`, `PEER_REGIONS` and the tenant move hold until something uses them. Approved.
- (2026-12-26) Read the Vault token from a file kept current by the Vault agent, rather than adding a Kubernetes login to Alga. The agent already runs beside the server and worker and handles renewal.
- (2026-12-26) Remove the hosted check in the Microsoft callbacks rather than adding an `IS_HOSTED` flag. The redirect in the sign-in state already decides the result.
- (2026-12-26) `POSTHOG_API_HOST` (flag management) still wins when set. Otherwise it follows `POSTHOG_UI_HOST`.
- (2026-12-26) `deploymentUrls.ts` loads no Node builtins, because browser-side tests and code reach it through server actions. The webhook address reads a tunnel file, so it is in `webhookUrl.ts`.
- (2026-12-26) Keep `skipTrailingSlashRedirect` although it was added for the `/ingest` proxy. Removing it would redirect every address that ends in a slash.
- (2026-12-26) Whether Vault is configured depends on settings only, not on the token file being readable. Callers treat "not configured" as permission to store secrets another way.

## Discoveries

- The map's line numbers predate several refactors. `getTenantBrandingByDomain` no longer contains a hardcoded domain.
- `DEPLOYMENT_PROFILE` (`shared/core/deploymentProfile.ts`) is `hosted` whenever it is unset, including for CE. It cannot tell our hosted service from a self-hosted install.
- `NEXTAUTH_URL`, `APPLICATION_URL`, `NEXT_PUBLIC_BASE_URL` and `NEXT_PUBLIC_APP_URL` all come from `appUrl` in the server chart and are all set in production.
- Session cookies set no domain, so a US session cookie is not sent to `eu.algapsa.com`.
- `tenantDb` write checks (`packages/db/src/lib/writeAdmission.ts`) only cover co-managed tenants and permanently remember all others as unrestricted. They cannot act as the move hold without changes.
- `tenants_suspended_reason_check` lists the allowed reasons, so a new reason needs a migration.
- `workflow-worker` has no Vault settings in production.
- `RESEND_DEFAULT_REGION` is read in `managedDomainActions.ts` but no chart sets it.
- No requests to `/ingest/` in 24 hours of Istio logs (about 760,000 lines, 2026-12-26).
- `email-service` and `workflow-worker` have no address settings in production. Both silently used the `algapsa.com` fallback: `email-service` when reading any mailbox, `workflow-worker` when building portal links.
- The Vault agent writes its token file with mode 0640 as group 1000. The server and `email-service` images run as 1000:1000, so they can read it.
- Existing problem, not changed: when Vault answers with an error, `extensions/installConfig.ts` stores extension secrets unencrypted, and drops saved ones while merging.

## Commands

- Find hardcoded addresses: `git grep -n 'algapsa\.com' -- ':!ee/mobile' ':!docs' ':!ee/docs' ':!sdk' ':!*.test.*' ':!*.md'`

## Open questions

- Which `temporal-worker` chart does the EU use?
