AMP imports now stream CSV conversion and validation, accept 5 million rows per
entity and 20 million per package, and stage/apply natively in the Enterprise
Temporal worker. Community continues to use pg-boss. The reviewed conversion,
cancellation, lock and recovery implementation is unchanged by this follow-up.

The worker deployments now provide an explicit direct PostgreSQL endpoint for
the apply lock. Helm leaves unset endpoint variables absent, preserving the
clear configuration error instead of falling back to transaction pooling. The
appliance matches alga-core's direct endpoint and uses its existing PostgreSQL
application login and password secret.

## Deploy notes

- **Before release**, configure `DB_HOST_ADMIN` and `DB_PORT_ADMIN` in the hosted
  temporal-worker values in **`nm-kube-config/temporal-worker`**, outside this
  repository (Helm: `db.adminHost` and `db.adminPort`). Otherwise **every hosted
  import fails at Apply** with `MIGRATION_DIRECT_DATABASE_REQUIRED`. Use a direct
  PostgreSQL endpoint accessible with the worker's application credentials,
  never a transaction-pooling endpoint. The hosted values must also retain
  `STORAGE_DEFAULT_PROVIDER=s3`, `EDITION=enterprise` and the server's S3 settings.
- **Drain in-flight phase 1 preparations before upgrading.** The removed
  `migration_stage` handler cannot consume old queued staging deliveries. An
  inspecting job without a prepare retry will eventually fail as
  `preparation_abandoned` and require re-upload.
- Review worker ephemeral disk headroom before advertising larger imports.
  Worktree workers must use `STORAGE_LOCAL_BASE_PATH=<worktree>/server/tmp/storage`;
  the Mission Control worker-spec fix remains an operator action.
- No external deployment, shared infrastructure change or push was performed.

## Validation

The direct-database and shared-tenant-secrets Helm suites pass: 17 tests across
two files. `git diff --check` passes. See SCRATCHPAD.md for the commands and
retained phase 2 evidence.
UI cancellation remains **NOT VERIFIED - missing browser-stage execution**;
the pipeline owns the remaining Applying → Cancelled scenario and the check
that applied counts stop. Large upload, conversion, findings total and preflight
browser scenarios already passed per the operator ledger and were not repeated.
