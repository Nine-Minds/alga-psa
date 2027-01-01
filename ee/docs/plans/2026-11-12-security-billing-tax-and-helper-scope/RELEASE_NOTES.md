# Tax configuration permissions

Tenant-wide tax configuration requires an MSP account with the dedicated permission for the operation. The permission catalog sync grants all three permissions to the default MSP Admin and Finance roles. Client-portal roles receive no dedicated tax-configuration grants. Custom MSP roles require explicit grants. General billing permissions do not grant access to change company-wide tax settings.

| Workflow | Required permissions |
| --- | --- |
| Open **Billing → Tax** and view tax rates | `billing:read` |
| Create tenant-wide tax configuration | `tax_configuration:create` |
| Edit tenant-wide tax configuration, defaults, or delegation | `tax_configuration:update` |
| Delete supported rates, components, thresholds, and holidays | `tax_configuration:delete` |
| Apply catalog tax-rate backfill | `tax_configuration:update` and `service:update` |
| Change an individual client's tax settings | `billing:update` and update access to the target client |
| Change an individual client's tax exemption | `client:update` and update access to the target client |
| Assign or change an individual client's default tax rate | `client:update` and update access to the target client |

Grant `billing:read` to staff who administer tax configuration from **Billing → Tax**. The mutation grants apply independently of screen access. Backfill also requires a valid saved default tax rate and a current preview for selected catalog items that still have no rate. The default Finance role receives the dedicated tax grants. Grant `service:update` explicitly if Finance needs to apply backfill.

Rate creation, editing, and deletion require a PSA tenant. Rate creation validates the region, date range, and percentage. Rate deletion checks for dependencies before removing a rate. On a client page, `client:read` loads client rate associations. Saving a new rate there refreshes the available rates and leaves the client's default unchanged.

## Before enabling enforcement

1. Run the permission catalog sync through migration `20270101160000_sync_tax_configuration_permissions.cjs` for your AlgaPSA tenants. Review the migration report for skipped tenants, errors, and unresolved default roles. Resolve any drift and verify the catalog again before deploying the enforcing application. See the [permission catalog audit instructions](../../../../server/migrations/utils/permissions/README.md#usage).
2. In **Settings → Security → Permissions**, select **MSP** and check that the default Admin and Finance roles have Create, Update, and Delete for `tax_configuration`. Switch to **Client portal** and verify that the dedicated tax permissions are absent from that view.
3. Before rollout, use **Settings → Security → User roles** to identify teams that use custom billing roles. Tell each team which permissions from the table to add for its tax workflows. In the MSP permissions view, grant only the operations each role needs and save the changes. Check other role assignments on the same accounts when verifying their effective access.
4. On a test tenant running the enforcing revision, verify these effective grants. Reload after each allowed write and check the saved values after each denial.

   | Test account | Expected result |
   | --- | --- |
   | MSP billing reader with `billing:read` | Opens **Billing → Tax** and can view rates. Tax mutations are denied. |
   | MSP tax editor with `billing:read` and `tax_configuration:update` | Edits tenant tax settings and previews backfill. Applying backfill requires an additional grant. |
   | MSP tax editor with those grants and `service:update` | Applies backfill to selected eligible catalog items. |
   | MSP rate creator with client-page access and `tax_configuration:create` | Creates a new tenant rate even when the client already has a default. Changing the default requires `client:update` and target-client scope. |
   | MSP user with per-client billing access | Changes tax settings for a client in scope with `billing:update`. Exemption and default assignment require `client:update` and target-client scope. Tenant tax writes require dedicated grants. |
   | Default MSP Admin and Finance | Both can manage tenant tax configuration. Verify Admin can apply backfill and Finance can apply it only with an effective `service:update` grant. |
   | Portal administrator | Dedicated tax-configuration permissions are absent. Client-portal billing grants cannot authorize MSP tax writes. |

The authorization, catalog synchronization, backfill, and client component regressions run offline. Sign-in, navigation, and the full role-by-role checklist require live verification on the deployed revision.
