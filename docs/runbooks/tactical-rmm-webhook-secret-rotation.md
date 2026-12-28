# Tactical RMM webhook secret rotation

Deploy the Tactical webhook authorization fix before replacing existing secrets. Run this procedure as an Alga operator with read access to the tenant inventory and write access to the configured tenant secret backend. Have an authorized Tactical integration administrator for each affected tenant available to update Tactical. Verify that Alga reads and writes the same secret backend and that deleting a secret cannot expose a fallback value.

## Preview and apply

Run from the repository root in a prepared release checkout with Node.js, workspace dependencies and built database and core packages. Load the deployment database and secret-provider configuration. Stop concurrent Tactical webhook secret edits while the fleet operation runs.

```sh
npx tsx scripts/rotate-tactical-webhook-secrets.ts
npx tsx scripts/rotate-tactical-webhook-secrets.ts --rotate --apply
```

The first command is a dry run. Review the tenant list and schedule the maintenance window before running the second command. Rotation skips secrets already issued in the new format, so rerunning the same apply command can finish tenants that failed. The command reports tenant IDs and outcomes. It does not print secret values.

To disable receipt of Tactical webhooks until administrators are ready to reconfigure them, preview and apply invalidation instead.

```sh
npx tsx scripts/rotate-tactical-webhook-secrets.ts --invalidate
npx tsx scripts/rotate-tactical-webhook-secrets.ts --invalidate --apply
```

## Update Tactical

For each affected tenant, open the Tactical RMM integration in Alga settings as an administrator authorized to manage the webhook secret. Copy the current secret and re-paste it into the `X-Alga-Webhook-Secret` header of the Tactical alert action webhook. After invalidation, opening the webhook configuration generates a fresh value. Keep the existing URL and payload configuration.

Alerts sent between replacement or invalidation and the Tactical configuration update are rejected. Recovery of that interval depends on Tactical delivery and retry behavior.

## Verification

Check the operation output for failed tenants and resolve any backend failures before retrying. Send a test alert from the updated Tactical action and verify Alga accepts and processes it. Where a previously issued value is available through approved secret handling, verify that it receives HTTP 401. Keep values out of terminal arguments, screenshots, tickets and logs.

## Rollback

If a Tactical action cannot be updated, leave the compromised value revoked. Disable the affected alert action until an authorized administrator can configure a fresh secret, then re-enable the action and verify delivery. Use the integration's rotate control to replace a new value that may have been exposed during the update.
