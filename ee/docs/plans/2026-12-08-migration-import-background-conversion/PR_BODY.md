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

- **Before release**, set `DB_HOST_ADMIN` and `DB_PORT_ADMIN` as environment
  entries under `extraEnv` in **`nm-kube-config/temporal-worker/hosted.values.yaml`**.
  One hosted deploy workflow uses the chart in `nm-kube-config`, which ignores
  `db.adminHost` and `db.adminPort`. Hosted StackGres port **5432 is PgBouncer in
  transaction mode**; **5433 is direct PostgreSQL**. Use the direct service host
  and port 5433 with the worker's application credentials. Otherwise every
  hosted import fails at Apply with `MIGRATION_DIRECT_DATABASE_REQUIRED`.
  Retain `STORAGE_DEFAULT_PROVIDER=s3`, `EDITION=enterprise` and server S3 settings.
- **Deploy the worker before the web app.**
- **Drain in-flight phase 1 preparations before upgrading.** The removed
  `migration_stage` handler cannot consume old queued staging deliveries. An
  inspecting job without a prepare retry will eventually fail as
  `preparation_abandoned` and require re-upload.
- Review worker ephemeral disk headroom before advertising larger imports.
  Worktree workers must use `STORAGE_LOCAL_BASE_PATH=<worktree>/server/tmp/storage`;
  the Mission Control worker-spec fix remains an operator action.
- No external deployment, shared infrastructure change or push was performed.

## Validation

Merge verification: SDK 70 tests, connectors 111 tests, CLI 25 tests, server
migration unit/relocation suites 613 tests, portability 5 tests, native worker
registration/direct-database contracts 18 tests, and all 70 incoming price-book
DB scenarios pass. The DB scenarios include native Temporal publication,
stale-review failure, cancellation and interrupted-apply recovery. Migration
package/jobs typechecks and the full worker build pass; 669 emitted modules
pass the Next/server-action boundary check and six migration entry points load
in plain Node. The private mc3 database was removed. See SCRATCHPAD.md for
commands, skipped opt-in checks and retained phase 2 evidence.

The operator verified UI cancellation on c55fdb4ae0: a 100,000-comment import
cancelled within 0.5 seconds at 14,650 comments; counts stayed fixed for 25 seconds,
and 14,668 identity mappings equalled 14,668 applied records. Large upload,
conversion, findings total, preflight and apply also passed in prior browser
checks. These scenarios were not repeated for the merge.
