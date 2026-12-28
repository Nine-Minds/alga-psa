# Tax configuration permissions

Tenant-wide tax configuration requires an MSP account with the dedicated permission for the operation. The permission catalog sync grants all three permissions to the default MSP Admin and Finance roles. Client-portal roles receive no dedicated tax-configuration grants. If your team uses custom MSP roles for tax administration, grant each role the permissions its members need.

| Permission | Allows |
| --- | --- |
| `tax_configuration:create` | Create tax rates, regions, components, thresholds, and holidays. |
| `tax_configuration:update` | Edit tax configuration, tax delegation, and defaults. Apply catalog tax rate backfills and dismiss the tax delegation notice. |
| `tax_configuration:delete` | Delete supported tax configuration records, including rates, components, thresholds, and holidays. |

Changing tax settings for an individual client still requires `billing:update`. Changing a client's tax exemption still requires `client:update`. Both require an MSP account with access to update the target client. Adding a tax rate from a client page creates a tenant-wide rate and requires `tax_configuration:create`.

## Before enabling enforcement

1. Run the permission catalog sync through migration `20261227090000_sync_tax_configuration_permissions.cjs` for your AlgaPSA tenants. Review the migration report for skipped tenants, errors, and unresolved default roles. Resolve any drift and verify the catalog again before deploying the enforcing application. See the [permission catalog audit instructions](../../../../server/migrations/utils/permissions/README.md#usage).
2. In **Settings → Security → Permissions**, select **MSP** and check that the default Admin and Finance roles have Create, Update, and Delete for `tax_configuration`. Switch to **Client portal** and verify that the dedicated tax permissions are absent from that view.
3. Use **Settings → Security → User roles** to identify accounts that rely on custom MSP roles for tax work. In the MSP permissions view, grant only the operations each role needs and save the changes. Check other role assignments on the same accounts when verifying their effective access.
4. On a test tenant running the enforcing revision, sign in with representative Admin, Finance, custom MSP, and client-portal accounts. Use **Billing → Tax** for supported tenant configuration operations. Verify that permitted writes persist after reload and denied writes leave the saved values intact. Include a custom MSP account with only the intended tax grants and an MSP account with only per-client billing access. Confirm that the latter can update an authorized client's tax settings, can change exemption only with `client:update`, and cannot change tenant tax configuration.
