# Temporal Worker Helm Chart

This Helm chart deploys the Temporal Worker component for the AlgaPSA application.

## Overview

The Temporal Worker is responsible for executing workflows and activities in the AlgaPSA system. It connects to a Temporal server and processes tasks from specified task queues.

## Prerequisites

- Kubernetes 1.19+
- Helm 3.0+
- Temporal server deployed and accessible
- PostgreSQL database
- (Optional) HashiCorp Vault for secret management

## Installation

### Standalone Installation

To install the chart with the release name `temporal-worker`:

```bash
helm install temporal-worker ee/helm/temporal-worker/
```

### As a Subchart

The temporal worker is included as an optional dependency in the main AlgaPSA helm chart. To enable it:

```bash
helm install alga-psa helm/ --set temporal-worker.enabled=true
```

## Configuration

The following table lists the configurable parameters and their default values.

### Basic Configuration

| Parameter | Description | Default |
|-----------|-------------|---------|
| `enabled` | Enable/disable the temporal worker deployment | `true` |
| `replicaCount` | Number of worker replicas | `2` |
| `image.repository` | Container image repository | `harbor.nineminds.com/nineminds/temporal-worker` |
| `image.tag` | Container image tag | `latest` |
| `image.pullPolicy` | Image pull policy | `Always` |
| `logLevel` | Logging level (debug, info, warn, error) | `info` |
| `applicationUrl` | Worker application URL; may be an internal service endpoint | `""` |
| `publicBaseUrl` | Public application URL used in recipient-facing links | `""` |

### Temporal Configuration

| Parameter | Description | Default |
|-----------|-------------|---------|
| `temporal.address` | Temporal frontend service address | `temporal-frontend.temporal.svc.cluster.local:7233` |
| `temporal.namespace` | Temporal namespace | `default` |
| `temporal.taskQueue` | Task queue name (comma-separated for multiple queues) | `tenant-workflows,portal-domain-workflows,email-domain-workflows` |
| `temporal.maxConcurrentActivityExecutions` | Max concurrent activities | `10` |
| `temporal.maxConcurrentWorkflowTaskExecutions` | Max concurrent workflow tasks | `10` |

### Scheduled extension invocations

Set the runner URL and a Secret reference when this worker handles scheduled extension invocations.

```yaml
runner:
  baseUrl: http://runner-exec.msp.svc.cluster.local
  serviceTokenSecret:
    name: extension-runner-credentials
    key: RUNNER_SERVICE_TOKEN
```

Create the Secret in the worker's namespace before deploying. Provision its key from the same per-install service credential used by the runner and the web application. The runner can live in a different namespace, as shown in the URL. Update the worker Secret and restart the worker pods as part of runner credential rotation. Leave the runner settings empty for workers that do not handle scheduled extensions.

### Legacy maintenance tracker retirement

Apply the EE schema migration for the deletion records during the normal database migration step. After global fan-out converges, the worker records each live legacy per-tenant schedule in PostgreSQL before deleting it. The record is scoped to the Temporal namespace ID. After deletion, the worker checks scheduler closure, waits through the three-hour drainage window, and checks for running executions and tracker-specific work. It retries hourly and resumes outstanding records on restart. If the delete response is lost, retained scheduler history can verify closure after the live observation. If both the response and the corresponding history are unavailable, automatic retirement defers and logs the missing evidence.

`maintenanceTrackerRetirement.enabled` defaults to `false` and controls the historical sweep for trackers whose schedule deletion was never recorded. Automatic retirement of verified new deletions runs with the default settings. To authorize historical cleanup, follow these steps.

1. Use an authorized read-only PostgreSQL connection to the hosted deployment. For the reported tenant, compare the count and timestamps with the reported 12 rows from September 28–30, 2026. Check that each candidate has runner `temporal`, a JSON boolean `recurring`, and a singleton key equal to `<type>:<tenant>`. Queued rows must have that same external ID. Pending rows may also have a null external ID. Both require a null external run ID. Keep the deployment value off if the row shape differs.

   ```sql
   BEGIN READ ONLY;
   SELECT job_id, tenant, type, status, runner_type, external_id, external_run_id,
          metadata->'recurring' AS recurring, metadata->>'singletonKey' AS singleton_key,
          metadata->>'workflowId' AS workflow_id,
          metadata->'serverExecution'->>'status' AS forwarded_status, created_at, updated_at
   FROM jobs
   WHERE tenant = :'hosted_tenant'::uuid
     AND runner_type = 'temporal'
     AND status IN ('queued', 'pending')
   ORDER BY created_at;
   ROLLBACK;
   ```

   Pass the tenant UUID as `psql -v hosted_tenant=<uuid>`.

2. Confirm the worker connects to the same Temporal namespace and PostgreSQL database that owned the legacy schedules, that legacy schedule writers are stopped, and that global fan-out is healthy. Check a representative legacy key using Temporal Schedule Describe. For an absent schedule, check the associated scheduler workflow close time and list running executions matching `TemporalScheduledById`. Inspect any tracker workflow ID by direct Describe and check the forwarded status separately. Confirm normal, continuous scheduler history retention of more than three hours, with any namespace resets or manual history removal accounted for. Verify that scheduler start, legacy run, and bookkeeping timeouts fit the three-hour drain window. Keep the value off if the namespace or drainage evidence is ambiguous.

   A three-day retention window cannot establish September 2026 schedule deletion history during a December review. An empty `TemporalScheduledById` running-execution result only describes current visibility. The missing-scheduler check uses the configured retention to assess drainage and relies on operator verification of namespace continuity. Keep historical cleanup disabled if that continuity is uncertain.

3. From the built worker with the deployment's database and Temporal settings, run `npm run migrate:legacy-maintenance-trackers` to preview all-tenant counts. Set `DB_NAME_SERVER`, `TEMPORAL_ADDRESS` and `TEMPORAL_NAMESPACE` explicitly. Compare the preview with the hosted sample and investigate unexpected counts or failures. Present and undrained schedules are deferred by the preview.

4. Obtain explicit operator approval after reviewing the evidence and dry-run counts. Then add the following to the release values used by Helm or GitOps and roll out the worker.

   ```yaml
   maintenanceTrackerRetirement:
     enabled: true
   ```

   Standalone deployments set `ALGA_RETIRE_LEGACY_MAINTENANCE_TRACKERS=true` in the worker container environment. The worker runs the historical sweep after processing the verified deletions. Watch for `Verified legacy maintenance tracker reconciliation completed` for automatic retirement and `Legacy maintenance tracker reconciliation completed` for historical cleanup. The worker makes another pass hourly.

5. To stop the historical sweep, set the release value to `false` and roll out again. Already retired rows retain their history and marker.

### Database Configuration

| Parameter | Description | Default |
|-----------|-------------|---------|
| `db.host` | PostgreSQL host | `postgresql.default.svc.cluster.local` |
| `db.port` | PostgreSQL port | `5432` |
| `db.adminHost` | Direct PostgreSQL host for native migration apply (never transaction-pooled) | `""` |
| `db.adminPort` | Direct PostgreSQL port for native migration apply | `""` |
| `db.serverDatabase` | Database name | `msp_server` |
| `db.user` | Database user | `msp_server` |
| `db.serverPasswordSecret.name` | Secret name for DB password | `db-secrets` |
| `db.serverPasswordSecret.key` | Secret key for DB password | `server-password` |

Set both `db.adminHost` and `db.adminPort` before enabling native migration apply.
The lock session uses `db.user` and `db.serverPasswordSecret`, so that role must
also be able to log in directly to PostgreSQL. Unset values omit the environment
variables and apply fails with `MIGRATION_DIRECT_DATABASE_REQUIRED`; there is no
fallback to the potentially pooled `db.host`/`db.port`.

### Secret Management

| Parameter | Description | Default |
|-----------|-------------|---------|
| `vault.enabled` | Enable Vault integration | `false` |
| `vault.role` | Vault role | `temporal-worker` |
| `vault.secretPath` | Vault secret path | `secret/data/alga-psa/temporal-worker` |
| `secrets.internalApiSharedSecret` | Shared secret for internal API (when Vault disabled) | `change-me-in-production` |
| `secrets.algaAuthKey` | Auth key (when Vault disabled) | `change-me-in-production` |

### Resources

| Parameter | Description | Default |
|-----------|-------------|---------|
| `resources.limits.cpu` | CPU limit | `1000m` |
| `resources.limits.memory` | Memory limit | `1Gi` |
| `resources.requests.cpu` | CPU request | `200m` |
| `resources.requests.memory` | Memory request | `512Mi` |

### Autoscaling

| Parameter | Description | Default |
|-----------|-------------|---------|
| `autoscaling.enabled` | Enable horizontal pod autoscaler | `true` |
| `autoscaling.minReplicas` | Minimum replicas | `2` |
| `autoscaling.maxReplicas` | Maximum replicas | `10` |
| `autoscaling.targetCPUUtilizationPercentage` | Target CPU utilization | `70` |
| `autoscaling.targetMemoryUtilizationPercentage` | Target memory utilization | `80` |

## Examples

### Basic Installation with Custom Values

```bash
cat <<EOF > my-values.yaml
replicaCount: 3

temporal:
  address: my-temporal.example.com:7233
  taskQueue: my-task-queue

db:
  host: my-postgres.example.com
  serverPasswordSecret:
    name: my-db-secrets
    key: password

resources:
  requests:
    cpu: 500m
    memory: 1Gi
EOF

helm install temporal-worker ee/helm/temporal-worker/ -f my-values.yaml
```

### Production Configuration with Vault

```bash
cat <<EOF > prod-values.yaml
replicaCount: 5

vault:
  enabled: true
  role: temporal-worker-prod
  secretPath: secret/data/prod/temporal-worker

resources:
  limits:
    cpu: 2000m
    memory: 4Gi
  requests:
    cpu: 1000m
    memory: 2Gi

autoscaling:
  enabled: true
  minReplicas: 5
  maxReplicas: 20
  targetCPUUtilizationPercentage: 60

podDisruptionBudget:
  enabled: true
  minAvailable: 2
EOF

helm install temporal-worker ee/helm/temporal-worker/ -f prod-values.yaml
```

### Integration with Main Chart

```bash
cat <<EOF > alga-values.yaml
temporal-worker:
  enabled: true
  replicaCount: 3
  db:
    host: postgresql.default.svc.cluster.local
    serverPasswordSecret:
      name: alga-psa-db-secrets
      key: server-password
  applicationUrl: https://app.algapsa.com
  publicBaseUrl: https://app.algapsa.com
EOF

helm install alga-psa helm/ -f alga-values.yaml
```

## Upgrading

To upgrade an existing release:

```bash
helm upgrade temporal-worker ee/helm/temporal-worker/
```

## Uninstalling

To uninstall/delete the release:

```bash
helm uninstall temporal-worker
```

## Troubleshooting

### Check Worker Status

```bash
kubectl get pods -l app.kubernetes.io/name=temporal-worker
kubectl logs -l app.kubernetes.io/name=temporal-worker
```

### Verify Configuration

```bash
kubectl describe configmap <release-name>-temporal-worker
```

### Common Issues

1. **Worker not connecting to Temporal**: Check the `temporal.address` configuration and ensure the Temporal frontend is accessible.

2. **Database connection errors**: Verify database credentials and connectivity. Check that the secrets are properly created.

3. **High memory usage**: Adjust `temporal.maxConcurrentActivityExecutions` and resource limits based on workload.

## Development

For local development and testing:

```bash
# Render templates locally
helm template temporal-worker ee/helm/temporal-worker/

# Dry run installation
helm install temporal-worker ee/helm/temporal-worker/ --dry-run --debug

# Lint the chart
helm lint ee/helm/temporal-worker/
```

## Support

For issues and questions, please refer to the main AlgaPSA documentation or create an issue in the project repository.
