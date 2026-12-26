# Scratchpad: region-aware hosting

Worktree `~/alga-psa.worktrees/region-aware`, branch `feature/region-aware`, from `main` at `ea04424816f`.

## Decisions

- (2026-12-26) Defer `REGION`, `PEER_REGIONS` and the tenant move hold until something uses them. Pending approval.
- (2026-12-26) Read the Vault token from a file kept current by the Vault agent, rather than adding a Kubernetes login to Alga. The agent already runs beside the server and worker and handles renewal.
- (2026-12-26) Remove the hosted check in the Microsoft callbacks rather than adding an `IS_HOSTED` flag. The redirect in the sign-in state already decides the result.

## Discoveries

- The map's line numbers predate several refactors. `getTenantBrandingByDomain` no longer contains a hardcoded domain.
- `DEPLOYMENT_PROFILE` (`shared/core/deploymentProfile.ts`) is `hosted` whenever it is unset, including for CE. It cannot tell our hosted service from a self-hosted install.
- `NEXTAUTH_URL`, `APPLICATION_URL`, `NEXT_PUBLIC_BASE_URL` and `NEXT_PUBLIC_APP_URL` all come from `appUrl` in the server chart and are all set in production.
- Session cookies set no domain, so a US session cookie is not sent to `eu.algapsa.com`.
- `tenantDb` write checks (`packages/db/src/lib/writeAdmission.ts`) only cover co-managed tenants and permanently remember all others as unrestricted. They cannot act as the move hold without changes.
- `tenants_suspended_reason_check` lists the allowed reasons, so a new reason needs a migration.
- `workflow-worker` has no Vault settings in production.
- `RESEND_DEFAULT_REGION` is read in `managedDomainActions.ts` but no chart sets it.

- No requests to `/ingest/` in the Istio logs for four 30-minute samples (0, 12, 60 and 84 hours before 2026-12-26 15:30 UTC). Check a full day before removing the rewrites.

## Commands

- Find hardcoded addresses: `git grep -n 'algapsa\.com' -- ':!ee/mobile' ':!docs' ':!ee/docs' ':!sdk' ':!*.test.*' ':!*.md'`

## Open questions

- Which `temporal-worker` chart does the EU use?
