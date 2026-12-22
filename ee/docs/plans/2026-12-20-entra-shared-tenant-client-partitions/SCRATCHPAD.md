# Shared Entra tenant implementation notes

## Baseline and decisions · 2026-12-20

Read against alga-psa origin/main b4804abccf. Recheck paths on the eventual slice base. No implementation or product tests have run as part of planning.

- One managed directory can feed distinct operational clients. Profiles divide costs inside a client. An identity has at most one current contact owner in a directory. A technician's authority derives independently from grants.
- Preview, contact sync and the Microsoft 365 license holder query all need the same decision. Divergence can leak data, disable the wrong contact or double count usage. Extract the pure decision once. Stage its adoption across consumers before allowing a second mapping.
- Keep directory reads outside database transactions. Verify the sibling mapping revision and current identity owner at write time. Resolve historical transfers explicitly. A second sync worker must never win by being the last writer.

## Code map

- ee/server/migrations/20260220143000_create_entra_phase1_schema.cjs defines both ux_entra_client_tenant_mappings_active and ux_entra_contact_links_entra_identity. Only the former needs to admit sibling clients. The latter currently covers inactive rows too. Check historical migrations before changing it. Keep one canonical pointer and preserve transfer history. The active-contact index is a separate guard. A nullable client on an unassigned suggestion needs its own uniqueness handling.
- Under ee/server/src/lib/integrations/entra, mapping/validation.ts rejects sibling clients outright. Follow confirmMappingsService.ts, confirmedMappingsService.ts, mappingPreviewService.ts, remap, unmap, initial sync and scheduled consumers. Look for maps keyed solely by managed tenant and first-row lookups.
- sync/userFilterConfig.ts distinguishes omitted fields from explicit overrides. Reuse userFilterPipeline.ts and existing group membership semantics. Check the upstream Graph field selection and paging before evaluating attributes. sync/syncEngine.ts accepts one client per execution. Compute sibling decisions before fan-out.
- sync/contactLinkRepository.ts currently merges on tenant, Entra tenant and object, including a new client and contact. Guard that update. sync/disableHandler.ts currently finds links by directory identity alone. Also scope its dry-run counters, contactMatcher.ts, contactReconciler.ts and reconciliationQueueService.ts.
- sync/clientPortalEntitlementResolution.ts and clientPortalProvisioning.ts own portal policy. Existing email attached to a different contact can return email_conflict. ee/server/src/lib/auth/ssoProviders.ts reads the resolved user's context. Verify the whole sign-in journey after a move, including changed entitlements and stale sessions.
- packages/co-managed/src/seatInvitation.ts records a contact and creates an internal user on acceptance. seatAuthority.ts reads assignment and arrangement state. seatRevocation.ts owns revocation. Use the current public lifecycle commands even if the EE relocation changes paths. Contact inactivity alone is insufficient. Coordinate with the own-client contact creation work to avoid duplicate contacts.
- shared/billingClients/billingProfileResolution.ts owns charge attribution. shared/rmm/mappingBillingProfile.ts illustrates validation and clearing on client change. packages/clients/src/actions/billingProfileContactActions.ts separates membership from visibility. Check packages/client-portal/src/actions/client-portal-actions/clientBillingProfileAccess.ts because absence of restrictions may mean all profiles in a client.

## Verification handoff

Run the migrated PostgreSQL suite against the EE schema and a distributed Citus fixture. Exercise Graph paging and group changes through the existing integration harness or simulator. Record actual results with the implementing slices. Repeat with a second PSA tenant and the same external object identifiers. Use synthetic data only. Check the CE build and disabled integration behavior whenever a shared boundary changes.
