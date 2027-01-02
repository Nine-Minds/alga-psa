# Complete Setup Guide

This guide provides step-by-step instructions for setting up the PSA system using Docker Compose, supporting both Community Edition (CE) and Enterprise Edition (EE).

If you want a turnkey on-premise install instead of running Docker Compose yourself, see the [Appliance Install Guide](appliance_install.md). It installs and configures AlgaPSA from a single bootable ISO.

> Note: The instructions below focus on the CE prebuilt images. Full EE setup guidance, including any edition-specific overrides, is being prepared and will be added soon.

## Prerequisites

- Docker Engine 24.0.0 or later
- Docker Compose v2.39.4 or later
- Git
- Text editor for configuration files

## Choose a Release

1. Clone the repository if you have not already:
   ```bash
   git clone https://github.com/nine-minds/alga-psa.git
   cd alga-psa
   ```
2. Fetch the latest remote refs and list release branches sorted by version:
   ```bash
   git fetch origin --prune
   git branch -r --list 'origin/release/*' --sort='version:refname'
   ```
3. Release branches follow the `release/<version>` pattern, including release candidates such as `release/1.0-rc3`. If you want the newest release branch, use the last entry from the command output above.
4. Check out the release branch you want to deploy:
   ```bash
   git checkout <release-branch>
   ```

## Initial Setup

1. Resolve the container image for the current checkout:
   ```bash
   ./scripts/set-image-tag.sh
   ```
   This checks for a published CE image matching the current `HEAD` short SHA. If it exists, the script pulls it and writes `.env.image` alongside `server/.env` with `ALGA_IMAGE_TAG=<sha>`. If no matching image exists, the script builds the CE image locally from the current checkout, tags it with that same SHA, and writes `.env.image`. If the worktree has uncommitted changes, the script builds locally with a `<sha>-local` tag so the image cannot be confused with the published commit image. Re-run the script whenever you upgrade or switch commits. If the local image build needs a larger Node.js heap, run `NEXT_BUILD_MAX_OLD_SPACE_SIZE=16384 ./scripts/set-image-tag.sh`.
2. Create required directories:
   ```bash
   mkdir -p secrets/tenants
   ```

## Secrets Configuration

1. Create secret files in the `secrets/` directory:

   The fastest option is the idempotent bootstrap script. On a fresh checkout it
   generates every required secret (including `credential_encryption_key`, the
   EE credentials-vault encryption key) with cryptographically random values; on
   an existing install it preserves every established value, adds only the new
   `credential_encryption_key`, and fails loudly instead of regenerating any
   other missing secret. It never overwrites existing files:
   ```bash
   ./scripts/generate-secrets.sh
   ```
   The manual steps below remain for operators who want to pin specific values.

   Use single quotes around secret values to prevent shell expansion of special characters (for example `$`, `!`, `*`, and backticks).
   If a secret contains a single quote (`'`), use a quoted heredoc instead:
   ```bash
   cat > secrets/email_password <<'EOF'
   your-secret-value
   EOF
   ```

Database secrets (replace placeholders with strong values):
```bash
echo 'your-secure-admin-password' > secrets/postgres_password
echo 'your-secure-app-password' > secrets/db_password_server
echo 'your-secure-hocuspocus-password' > secrets/db_password_hocuspocus
```

Redis Secret:
```bash
echo 'your-secure-password' > secrets/redis_password
```

Authentication secret:
```bash
echo 'your-32-char-min-key' > secrets/alga_auth_key
```

Security Secrets:
```bash
echo 'your-32-char-min-key' > secrets/crypto_key
echo 'your-32-char-min-key' > secrets/token_secret_key
echo 'your-32-char-min-key' > secrets/nextauth_secret
echo "$(openssl rand -base64 32)" > secrets/credential_encryption_key
```

Email & OAuth Secrets:
```bash
echo 'your-email-password' > secrets/email_password
echo 'your-client-id' > secrets/google_oauth_client_id
echo 'your-client-secret' > secrets/google_oauth_client_secret
```

IMAP OAuth signing key (required to connect or reconnect IMAP mailboxes with OAuth):
```bash
umask 077
openssl rand -hex 32 > secrets/OAUTH_STATE_SIGNING_KEY
```
IMAP OAuth initiation and callback sign a short-lived, single-use state grant with `OAUTH_STATE_SIGNING_KEY`. Without the key, IMAP OAuth fails closed and the mailbox cannot be authorized. With the prebuilt Compose stacks the file is only mounted when you add the `docker-compose.prebuilt.oauth-state-signing-key.yaml` overlay after the edition file; alternatively, supply the key through the environment or Vault provider. Every server instance must read the same value. See [IMAP OAuth state signing key](../security/imap-oauth-state-signing-key.md) for all provider options and verification steps.

2. Set proper permissions:
```bash
chmod 600 secrets/*
```

## Environment Configuration

1. Copy the appropriate environment template:

```bash
cp .env.example server/.env
```

2. Open `server/.env` in your editor and confirm these core settings (adjust as needed):
   - `DB_TYPE=postgres` (required)
   - `DB_USER_ADMIN=postgres`
   - `DB_NAME_HOCUSPOCUS=hocuspocus`
   - `DB_USER_HOCUSPOCUS=hocuspocus_user`
   - `HOST=http://localhost:3000` (use your public domain in production)
   - `LOG_LEVEL=INFO`
   - `LOG_IS_FORMAT_JSON=false`
   - `LOG_IS_FULL_DETAILS=false`
   - `EMAIL_ENABLE` (optional off switch: leave unset, or set `false` to disable system email; mail is sent once credentials below are configured)
   - `EMAIL_FROM=noreply@example.com`
   - `EMAIL_HOST=smtp.gmail.com`
   - `EMAIL_PORT=587`
   - `EMAIL_USERNAME=noreply@example.com`
   - `NEXTAUTH_URL=http://localhost:3000`
   - `NEXT_PUBLIC_BASE_URL=http://localhost:3000` (required; use your public URL in production)
   - `NEXTAUTH_SESSION_EXPIRES=86400`

   Optional: enable collaborative editing by setting `REQUIRE_HOCUSPOCUS=true`.

Note: The system performs validation of these environment variables at startup. Missing or invalid values will prevent the system from starting.

## Build a local Enterprise Edition image

Run both commands from the repository root using Docker with Buildx. Use a clean checkout or a disposable copy if you need to keep existing build output. The export script replaces `server/.next` and writes package `dist` directories into the checkout.

```bash
export NEXT_PUBLIC_BASE_URL=https://psa.example.test
export NEXT_PUBLIC_HOCUSPOCUS_URL=wss://collab.example.test
export NEXT_PUBLIC_FORCE_FEATURE_FLAGS=example-flag:true

# Compile EE and export Next.js and workspace package artifacts.
./scripts/export-production-artifacts.sh enterprise

# Package those artifacts into the runnable image and load it locally.
docker buildx build --platform "${ALGA_IMAGE_PLATFORM:-linux/amd64}" \
  --load -f ee/server/Dockerfile -t alga-psa-ee:local .
```

Replace the sample values with public settings for your deployment. The export script forwards only these three public variables from the shell. An exported value takes precedence over the build defaults, including when you explicitly set it to an empty string. The Docker build context excludes local `server/.env` and root `.env` files.

| Setting | Default when unset |
| --- | --- |
| `NEXT_PUBLIC_BASE_URL` | `http://localhost:3000` from `.env.example` |
| `NEXT_PUBLIC_HOCUSPOCUS_URL` | The browser uses the same-origin `/hocuspocus` endpoint in production. Route that path to Hocuspocus in your reverse proxy. |
| `NEXT_PUBLIC_FORCE_FEATURE_FLAGS` | No forced flags. Use comma-separated `flag:value` pairs to set overrides. |

Next.js inlines direct references to these settings during compilation. Run both stages again when changing the compiled values. Supply server settings such as `NEXTAUTH_URL` and database connection configuration at container startup. Set runtime URLs for server consumers that read them, even when you also set a public build value. Recreate the container to apply runtime configuration changes.

Generate or provision secrets on the deployment host as described above. The EE Compose configuration mounts secret files under `/run/secrets`. For other deployments, use the same mount paths or configure the supported runtime secret providers. Make files readable by the container user (UID `1000`). Reserve build arguments for public settings and keep credentials out of the build context. The two `.env` files in the image come from the tracked `.env.example` template.

Inspect the image without starting the application or mounting secrets:

```bash
bash scripts/tests/ee-image-secrets.test.sh alga-psa-ee:local
docker image inspect --format 'user={{.Config.User}} layers={{len .RootFS.Layers}}' alga-psa-ee:local
docker run --rm --network none --read-only --entrypoint /bin/sh alga-psa-ee:local \
  -c 'find /app -name ".env*" -print'
```

The guard checks that `/app/secrets` is absent. The other commands show the runtime user, layer count and environment file paths without printing configuration values. Expect the two template copies at `/app/.env` and `/app/server/.env`. Examine any additional paths before distributing the image. Keep raw image configuration, history and layer exports restricted when investigating a suspect image because they may contain values from earlier builds.

### Investigate older BuildKit caches

`docker buildx build --no-cache` bypasses cached build steps for that invocation. A clean rebuild requires bypassing the cache during artifact compilation as well as packaging. Running the packaging stage with `--no-cache` still uses the `.next` and `dist` files already present in the checkout. A rebuild does not erase retained build records, layers or cache exports. You can also run both commands with `BUILDX_BUILDER` set to a fresh dedicated builder to avoid reusing historical local cache records.

Identify the builder used for the suspect build and inspect its cache before deciding what to remove:

```bash
docker buildx ls
docker buildx du --builder "$builder" --verbose
```

Set `builder` to the builder name from the list. On a builder you administer, preview and prune a specific reclaimable record by its cache ID:

```bash
docker buildx du --builder "$builder" --filter "id=$cache_id"
docker buildx prune --builder "$builder" --filter "id=$cache_id"
```

Set `cache_id` from the inspection output. Related records can retain the same data. If you need to retire a disposable builder's entire cache, coordinate removal with its owner. Pruning a shared builder can evict other projects' layers and slow or disrupt their builds. Check separately for exported caches, published images, local archives and build logs. Builder pruning does not remove those copies. If a real credential may have reached any of them, rotate or revoke it and follow your incident retention and cleanup procedures.

## Docker Compose Configuration

> All commands in this section assume you have run `./scripts/set-image-tag.sh` and that `.env.image` sits alongside `server/.env`. Always pass both env files so Compose pulls the correct prebuilt image.

```bash
docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
  --env-file server/.env --env-file .env.image up -d
```

> Compose now creates a project-scoped network automatically, so multiple checkouts can run in parallel without fighting over `sebastian_app-network`. If you previously ran the stack from another directory, bring that one down first to clean up the old shared network.

> Note: The `-d` flag runs containers in detached/background mode. Remove the `-d` flag if you want to monitor the server output directly in the terminal.

### Initial Login Credentials

The first successful boot seeds a sample workspace admin account and prints its credentials to the server logs. Tail the logs right after the stack starts so you can copy the values for your first login:

```bash
docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
  --env-file server/.env --env-file .env.image logs -f
```

Look for a banner similar to the following (password redacted here for safety—yours will show the real value):

```
sebastian_server_ce  | 2025-02-10 15:12:23 [INFO   ]: *******************************************************
sebastian_server_ce  | 2025-02-10 15:12:23 [INFO   ]: ******** User Email is -> [ glinda@emeraldcity.oz ]  ********
sebastian_server_ce  | 2025-02-10 15:12:23 [INFO   ]: ********       Password is -> [ ****REDACTED**** ]   ********
sebastian_server_ce  | 2025-02-10 15:12:23 [INFO   ]: *******************************************************
```

> Copy the credentials before stopping the logs. After you sign in, update the password for production use.

The CE stack now includes the `workflow-worker` service by default, giving you a production-like asynchronous processing setup without additional compose overrides. The `ALGA_IMAGE_TAG` value determines which server image is used; `./scripts/set-image-tag.sh` ensures it matches the current checkout by either pulling the published image for `HEAD` or building that image locally.

## Production Setup (Persistent Storage)

For production-like deployments, persist both your database and uploaded documents to named Docker volumes. This keeps data safe across container restarts and image updates.

- Database volume: `postgres_data` (mounted at `/var/lib/postgresql/data`)
- Documents/files volume: `files_data` (mounted at `/data/files`)

The CE prebuilt compose now includes these volumes by default. When you run the compose command above, Docker will automatically create and attach them.

Recommended environment config for storage (add to `server/.env`):
```bash
STORAGE_DEFAULT_PROVIDER=local
STORAGE_LOCAL_BASE_PATH=/data/files
```

Verify volumes:
```bash
docker volume ls | grep -E "postgres_data|files_data"
```

### Network Exposure

By default the stack publishes only `server` (port 3000) and `hocuspocus` (port 1234) on the host. Your reverse proxy needs those two. Postgres, PgBouncer, and Redis are reachable only on the Compose network, so the other containers use them and nothing outside Docker can.

Do not rely on a host firewall to protect a published port. Docker adds its own rules for published ports, and those rules are evaluated before ufw and firewalld. Filtering a published port requires rules in the `DOCKER-USER` chain. Not publishing the port at all is the safe default.

#### Host access on the same machine

To reach Postgres, PgBouncer, or Redis from tools on the Docker host, add `docker-compose.expose-infra.yaml` as the **last** `-f` file. It binds the three services to `127.0.0.1`:

```bash
docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
  -f docker-compose.expose-infra.yaml \
  --env-file server/.env --env-file .env.image up -d
```

Check the result:

```bash
docker ps --format '{{.Names}}\t{{.Ports}}'
```

You should see `127.0.0.1:5432->5432/tcp`, `127.0.0.1:6432->6432/tcp`, and `127.0.0.1:6379->6379/tcp`. Use `127.0.0.1` rather than `localhost` in connection strings. Some clients try the IPv6 address `::1` first, and the loopback binding is IPv4 only.

The overlay uses the host ports from `EXPOSE_DB_PORT` (5432), `EXPOSE_PGBOUNCER_PORT` (6432), and `EXPOSE_REDIS_PORT` (6379). Set them in your environment file if those ports are taken.

#### Remote access

Use an SSH tunnel to the loopback port. Nothing else needs to listen on a network interface:

```bash
ssh -L 5432:127.0.0.1:5432 user@your-docker-host
psql -h 127.0.0.1 -p 5432 -U postgres server
```

If a tool cannot use a tunnel, set `EXPOSE_INFRA_BIND_ADDR` to the address of one private or VPN interface, and restrict that address in the `DOCKER-USER` chain:

```bash
# In server/.env or your shell: bind to one private address
EXPOSE_INFRA_BIND_ADDR=10.8.0.5
```

```bash
# Allow Postgres only from the VPN subnet; drop it from everything else.
# Replace eth0 with the host's external interface.
sudo iptables -I DOCKER-USER -i eth0 -p tcp -m conntrack --ctorigdstport 5432 \
  ! -s 10.8.0.0/24 -j DROP
```

> **Never set `EXPOSE_INFRA_BIND_ADDR=0.0.0.0`.** It publishes the database and cache on every network the host is connected to, including the public internet on a cloud VM. `EXPOSE_INFRA_BIND_ADDR` applies only to Postgres, PgBouncer, and Redis. It does not change the `server` or `hocuspocus` ports.

`iptables` rules do not survive a reboot unless you save them with your distribution's tooling, for example `iptables-persistent`.

#### Changing published ports in your own override file

Override files and `extends` add to a service's `ports:` list. They never replace it. To remove a published port or replace the list, use `!reset` or `!override`. `!reset` needs Docker Compose 2.24 or later; `!override` needs 2.24.4 or later:

```yaml
# docker-compose.local.yaml
services:
  hocuspocus:
    ports: !reset []          # publish nothing
  server:
    ports: !override          # replace the list
      - "127.0.0.1:3000:3000"
```

Add your file after the other `-f` files, and keep `docker-compose.expose-infra.yaml` last if you use it.

The source-built production overlay, `docker-compose.prod.yaml`, uses `!reset` to publish no database or cache ports. Use Compose 2.39.4 or later for all source-built and prebuilt stacks because their hardening policy uses `security_opt: !override` to prevent duplicate inherited options.

#### Maintenance without host ports

Database maintenance does not need host ports. `docker compose exec postgres psql -U postgres server` opens a shell in the database container, and the backup commands below use `docker exec`.

### Backups

- Postgres (logical backup using pg_dump — recommended). Replace the container name if you customized it.
  ```bash
  PGPASSWORD=$(cat secrets/postgres_password) \
  docker exec -e PGPASSWORD=${PGPASSWORD} $(docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml --env-file server/.env --env-file .env.image ps -q postgres) \
    pg_dump -U postgres -d server -Fc -f /tmp/pg_backup.dump
  docker cp $(docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml --env-file server/.env --env-file .env.image ps -q postgres):/tmp/pg_backup.dump ./pg_backup_$(date +%F).dump
  ```

- Postgres (quick snapshot of the data volume — use when DB is stopped):
  ```bash
  docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml --env-file server/.env --env-file .env.image stop server pgbouncer postgres
  docker run --rm -v <project>_postgres_data:/var/lib/postgresql/data -v "$PWD":/backup alpine \
    tar czf /backup/postgres_volume_$(date +%F).tar.gz -C /var/lib/postgresql/data .
  docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml --env-file server/.env --env-file .env.image start postgres pgbouncer server
  ```

- Files/documents volume:
  ```bash
  docker run --rm -v <project>_files_data:/data/files -v "$PWD":/backup alpine \
    tar czf /backup/files_volume_$(date +%F).tar.gz -C /data/files .
  ```

Note: Volume names are prefixed by your Compose project (e.g., `<project>_postgres_data`). If you customized `APP_NAME` or use `-p` with compose, check with `docker volume ls` and substitute accordingly.

### Restores (brief)

- Postgres (pg_restore). Create an empty database first if needed.
  ```bash
  PGPASSWORD=$(cat secrets/postgres_password) \
  docker cp ./pg_backup.dump $(docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml --env-file server/.env --env-file .env.image ps -q postgres):/tmp/pg_backup.dump
  docker exec -e PGPASSWORD=${PGPASSWORD} $(docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml --env-file server/.env --env-file .env.image ps -q postgres) \
    pg_restore -U postgres -d server --clean --if-exists /tmp/pg_backup.dump
  ```

- Files/documents volume:
  ```bash
  docker run --rm -v <project>_files_data:/data/files -v "$PWD":/backup alpine \
    sh -c "rm -rf /data/files/* && tar xzf /backup/files_volume.tgz -C /data/files"
  ```

### Notes

- The application’s local storage provider writes to `/data/files` inside the server container. Using the named volume `files_data` keeps those assets across restarts without host-permission tweaks.
- `docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml --env-file server/.env --env-file .env.image down` followed by `... up -d` is safe for restarts. Avoid adding `-v` unless you explicitly intend to wipe Postgres/files volumes.
- To inspect the volume contents from the host, use `docker run --rm -v <project>_postgres_data:/var/lib/postgresql/data busybox ls /var/lib/postgresql/data` (replace the volume name if you changed `APP_NAME` or pass `-p`).

## Container user

The server, setup, workflow-worker and email-service containers, and the compose Redis container, run as uid 1000 (`node`) instead of root. Every service also sets `no-new-privileges`, and the long-running non-root application containers drop all Linux capabilities.

A short-lived `runtime-permissions` container runs first on every `docker compose up`. It is the only application-image container that runs as root, and it holds only the capabilities it needs to change file ownership. It:

- changes ownership of the `files_data` volume to uid 1000,
- sets the owner and mode of the files in `./secrets` to `1000:1000` and `0600`, and
- repairs the tenant secret store under `secrets/tenants` (owner uid 1000, directories `0700`, files `0600`).

Each step only touches entries that are not already correct, so a second run changes nothing.

### Upgrading

On the first start after upgrading, `runtime-permissions` changes the owner of the files in `./secrets` on the host. Other host users that read those files, for example a backup job that runs as an unprivileged user, lose access unless they run as root or uid 1000. If your login uid is not 1000, use `sudo` to read or edit the files from then on.

To make the change yourself instead:

```bash
sudo chown -R 1000:1000 secrets
sudo find secrets -maxdepth 1 -type f -exec chmod 600 {} +
scripts/repair-secret-permissions.sh --apply --path secrets/tenants --uid 1000
```

If a file cannot be changed (some network and desktop-virtualized file systems refuse `chown`), `runtime-permissions` stops with an error that names the file, and the application services do not start.

Uploaded files now go to the `files_data` volume (`STORAGE_LOCAL_BASE_PATH=/data/files`). Earlier releases wrote uploads from the prebuilt server image into the container layer, so they were lost when the container was recreated. Files uploaded by earlier releases are not migrated.

### Snap-installed Docker

Docker installed from the snap package applies an AppArmor profile that rejects `no-new-privileges`, so every container fails to start. Check how Docker is installed:

```bash
snap list docker
```

If it is listed, turn the option off for that host in `server/.env` (or your shell):

```bash
ALGA_NO_NEW_PRIVILEGES=false
```

Leave the variable unset everywhere else. The default is `true`.

## Monitoring

You can monitor the initialization process through Docker logs:
```bash
docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
  --env-file server/.env --env-file .env.image logs -f
```

## Troubleshooting

### Postgres authentication loop
- Continuous `password authentication failed for user "postgres"` or `role "hocuspocus_user" does not exist` messages mean the secrets on disk no longer match the credentials stored inside the `postgres_data` volume.
- If you need to keep existing data, sync the passwords and recreate the missing role:
  ```bash
  docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
    --env-file server/.env --env-file .env.image exec postgres \
    psql -U postgres -c "ALTER ROLE postgres WITH PASSWORD '$(cat secrets/postgres_password)';"

  docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
    --env-file server/.env --env-file .env.image exec postgres \
    psql -U postgres -c "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hocuspocus_user') THEN CREATE ROLE hocuspocus_user LOGIN PASSWORD '$(cat secrets/db_password_hocuspocus)'; ELSE ALTER ROLE hocuspocus_user WITH PASSWORD '$(cat secrets/db_password_hocuspocus)'; END IF; END $$;" 
  ```
- To start fresh (wipes the database), stop the stack and remove the named volumes before bringing it back up:
  ```bash
  docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
    --env-file server/.env --env-file .env.image down -v
  docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
    --env-file server/.env --env-file .env.image up -d
  ```
- The first start after an upgrade from v1.6.0 or earlier sets the `postgres` role's password to `secrets/postgres_password` once, while it replaces legacy `trust` entries in `pg_hba.conf`. See [Postgres authentication](#postgres-authentication-upgrading-from-v160-or-earlier). Later secret changes are not synced automatically, so use the commands above.
- `setup` stops with `pg_hba.conf has rules that do not require a password` when a `trust` rule is present. Recreate the `postgres` container to repair it, or change the listed rules to `md5` and run `SELECT pg_reload_conf();`.
- After credentials are in sync, the `setup` container will finish running and migrations plus seed data will be applied automatically.

## Verification

1. Check service health:
```bash
docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
  --env-file server/.env --env-file .env.image ps
```

2. Access the application:
- Development: http://localhost:3000
- Production: https://your-domain.com

3. Verify logs for any errors:
```bash
docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
  --env-file server/.env --env-file .env.image logs [service-name]
```

## Common Issues & Solutions

### Environment Validation Issues
- Check all required variables are set
- Verify DB_TYPE is set to "postgres"
- Ensure LOG_LEVEL is a valid value
- Verify email addresses are valid
- Check numeric values are > 0
- Verify URLs are valid

### Database Connection Issues
- Verify secret files exist and have correct permissions
- Check database host/port configuration
- Ensure PostgreSQL container is running
- Verify postgres_password for admin operations
- Verify db_password_server for application access
- Check RLS policies if access is denied

### Redis Connection Issues
- Verify redis_password secret exists
- Check redis host/port configuration
- Ensure Redis container is running

### Authentication Issues
- Verify alga_auth_key secret exists and is properly configured
- Ensure authentication key is at least 32 characters long
- Check permissions on alga_auth_key secret file

### Hocuspocus Issues
- Check REQUIRE_HOCUSPOCUS setting
- Verify service availability if required
- Check connection timeout settings
- Verify database access

### Service Startup Issues
- Check service logs for specific errors
- Verify all required secrets exist
- Ensure correct environment variables are set
- Verify database users and permissions

## Security Checklist

✓ All secrets created with secure values
✓ Secret files have restricted permissions (600)
✓ Environment files configured without sensitive data
✓ Production environment uses HTTPS
✓ Database passwords are strong and unique
✓ Redis password is configured
✓ Authentication key (alga_auth_key) is properly configured
✓ Encryption keys are at least 32 characters
✓ RLS policies properly configured
✓ Database users have appropriate permissions
✓ `pg_hba.conf` has no `trust` entries
✓ Environment variables properly validated

## Production/Public Deployment Configuration

When deploying for public access (not localhost), additional configuration is required:

### Authentication URL Configuration
The `NEXTAUTH_URL` environment variable must match your public domain:

For local development:
```bash
NEXTAUTH_URL=http://localhost:3000
```

For production deployment:
```bash
NEXTAUTH_URL=https://your-domain.com
NEXT_PUBLIC_BASE_URL=https://your-domain.com
HOST=https://your-domain.com
```

`NEXT_PUBLIC_BASE_URL` is required by the prebuilt Compose stack. Marketing
emails use it for recipient-facing unsubscribe, click-tracking, and open-tracking
links. Set it to an origin that email recipients can reach.

### SSL/TLS Configuration
For production deployments:
1. Ensure your domain has valid SSL certificates
2. Configure your reverse proxy (nginx, Apache, etc.) for HTTPS
3. Update `NEXTAUTH_URL` and `NEXT_PUBLIC_BASE_URL` to use the same public `https://` origin
4. Verify OAuth providers (if used) allow your production domain

### Reverse Proxy Configuration

The docker-compose stack runs the Next.js `server` container on port 3000 and
the `hocuspocus` container (real-time notifications and collaborative editing)
on port 1234 — separately, with no built-in reverse proxy in front. Your proxy
must route **two paths** for the application to work fully:

- `/hocuspocus` → `hocuspocus:1234` (with WebSocket upgrade headers)
- everything else → `server:3000`

If `/hocuspocus` is missing, browsers will show a "Reconnecting to server…"
indicator on the notifications bell and live notification updates will fall
back to 30-second polling.

#### nginx
```nginx
server {
    server_name your-domain.com;
    # ... your SSL/TLS config ...

    location /hocuspocus {
        proxy_pass http://hocuspocus:1234;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;   # long-lived WS connections
        proxy_send_timeout 3600s;
    }

    location / {
        proxy_pass http://server:3000;
        proxy_set_header Host $host;
        # ... usual headers ...
    }
}
```

#### Caddy
```
your-domain.com {
    reverse_proxy /hocuspocus* hocuspocus:1234
    reverse_proxy * server:3000
}
```
WebSocket upgrade is automatic in Caddy. Order matters — the `/hocuspocus*`
matcher must come before the catch-all.

#### Nginx Proxy Manager
In the proxy host's **Custom Locations** tab, add a location with:
- Define Location: `/hocuspocus`
- Scheme: `http`
- Forward Hostname/IP: the docker host (or hocuspocus container if reachable)
- Forward Port: `1234`

Make sure **Websockets Support** is enabled on the proxy host. The default
"Forward Hostname / IP" + "Forward Port" on the Details tab continues to
serve the catch-all to the `server` container on port 3000.

#### Cloudflare Tunnel
Add a separate ingress rule for the `/hocuspocus` path pointing to
`http://hocuspocus:1234`, and ensure WebSockets are enabled in the tunnel
configuration.

### Email Configuration for Production
Update email settings for production notifications:
```bash
# EMAIL_ENABLE is optional; set EMAIL_ENABLE=false only to turn system email off
EMAIL_FROM=noreply@your-domain.com
EMAIL_HOST=your-smtp-server.com
EMAIL_USERNAME=noreply@your-domain.com
```

### Security Considerations
- Use strong, unique secrets (different from development)
- Ensure all secret files have proper permissions (600)
- Configure firewall rules appropriately
- Regular backup procedures
- Monitor access logs

## Upgrading

When upgrading from a previous version:

1. Backup all data:
   ```bash
   docker compose --env-file server/.env --env-file .env.image exec postgres \
     pg_dump -U postgres server > backup.sql
   ```

2. Fetch the latest release branches, choose the target `release/*` branch, and check it out:
   ```bash
   git fetch origin --prune
   git branch -r --list 'origin/release/*' --sort='version:refname'
   git checkout <release-branch>
   ```

3. Run `./scripts/set-image-tag.sh` again so `.env.image` updates to the new checkout SHA, pulling the matching published image when available or building it locally when it is not.

4. Restart the stack. The image has already been pulled or built by `./scripts/set-image-tag.sh`:
   ```bash
   docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
     --env-file server/.env --env-file .env.image down
   docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
     --env-file server/.env --env-file .env.image up -d
   ```

   Postgres, PgBouncer, and Redis no longer publish host ports, so Compose recreates those containers when you restart. The data in `postgres_data` is not affected. If something on the host connects to `localhost:5432`, `6432`, or `6379`, add `-f docker-compose.expose-infra.yaml` as the last file. See [Network Exposure](#network-exposure).

5. Review changes in:
   - Docker Compose files
   - Environment variables
   - Secret requirements
   - Database schema
   - RLS policies
   - Protocol Buffer definitions (EE only)

6. Update configurations as needed and verify the application starts cleanly before removing the old backups.

### Finish the software inventory upgrade

This applies once, to an install that already has software inventory when you upgrade to the release that keeps side-by-side installations of one program. New installs, and installs with no software inventory, switch during the database migration and need nothing from you.

Until you finish these steps, software inventory is read-only. Edits, imports, and RMM software syncs report that software changes are paused until an administrator finishes the upgrade.

There is no automatic way back. Once the switch runs, the only way to return to the old release is to restore your backup, which discards everything recorded since.

1. Take a database backup before you upgrade. See [Backups](#backups).
2. Tell your team to stop editing software and running imports.
3. Upgrade and restart the stack with the steps above. Stopping the old containers ends every process that writes software the old way. If you run additional AlgaPSA servers or workers against this database, stop or upgrade them too.
4. Run the switch:

   ```bash
   docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
     --env-file server/.env --env-file .env.image \
     exec server sh -c 'cd /app/server && PGHOST=postgres PGPORT=5432 PGDATABASE=server PGUSER=postgres PGPASSWORD=$(cat /run/secrets/postgres_password) node scripts/cutover-software-installations.cjs --writers-drained'
   ```

   It prints `Software installation cutover complete`. Connect to Postgres directly, as above, and not through PgBouncer. With an external database, set `PGHOST`, `PGPORT`, and the credentials to its direct endpoint. If the command stops on a lock timeout, nothing changed. Run it again.
5. Resume software edits and imports.
6. Verify the result. Open a device, save a change to its software list, and run an RMM software sync if you use one. Running the command a second time changes nothing.

### Postgres authentication (upgrading from v1.6.0 or earlier)

Postgres now requires a password for every network connection. Earlier releases could create the `postgres_data` volume with legacy `trust` entries in `pg_hba.conf`. Those entries accepted connections without a password.

Fresh installs need no action. On an existing install, the first `up` after the upgrade repairs the volume before Postgres starts listening:

- The `postgres` container rewrites every `trust` entry in `pg_hba.conf` to `md5`.
- It sets the `postgres` role's password to the value in `secrets/postgres_password`. Components of the stack already use that secret, so they keep working.
- It saves the original file as `$PGDATA/pg_hba.conf.pre-trust-removal` (mode 600).
- It leaves the `app_user` and `hocuspocus_user` passwords alone. The `setup` container applies them from their secrets on every run.

Look for this line in the `postgres` logs:

```text
alga-postgres: Repaired legacy trust rules in /var/lib/postgresql/data/pg_hba.conf (now md5); superuser 'postgres' password synced to the configured secret; original saved to ...
```

To check the result, list the active rules. None of them should end in `trust`:

```bash
docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
  --env-file server/.env --env-file .env.image exec postgres \
  sh -c 'grep -v "^#" "$PGDATA/pg_hba.conf" | grep -v "^$"'
```

If you run Postgres outside these compose files, make the same change by hand. Set every `trust` method in `pg_hba.conf` to `md5`, make sure each login role has a password, then run `SELECT pg_reload_conf();`.

The stack refuses to start in three cases:

- `POSTGRES_HOST_AUTH_METHOD=trust is not allowed`: the postgres container found that environment value. Remove it or set it to `md5`.
- `no postgres password is available`: the volume still has legacy entries, and `secrets/postgres_password` is empty or missing. Restore the secret and start again.
- `pg_hba.conf has rules that do not require a password`: `setup` found a rule without a password after Postgres started. Recreate the `postgres` container so it repairs the file, or fix the rule by hand as described above.

### PgBouncer authentication (upgrading from earlier versions)

PgBouncer now enforces `md5` password authentication on every connection. The `postgres` superuser has been removed from PgBouncer's `userlist.txt`; only `app_user` and `hocuspocus_user` are listed there.

**What this means for external connections:**

- **Application connections** go through PgBouncer (port 6432) using `app_user`. Nothing changes for the running stack itself.
- **Administrative connections** (psql, migrations, schema inspection) must connect directly to Postgres on port 5432, not through PgBouncer. Use `postgres` or another superuser on the direct port.
- **External database tools** (TablePlus, DBeaver, pg_dump) that previously connected as `postgres` through PgBouncer must switch to either `app_user` through PgBouncer, or any superuser directly on port 5432.

**Developers running the server outside Docker:**

If you run `server` on the host rather than in a container, set two additional environment variables in `server/.env` so the server can reach Postgres directly for admin operations:

```env
DB_HOST_ADMIN=127.0.0.1
DB_PORT_ADMIN=5432
```

`DB_HOST_ADMIN` and `DB_PORT_ADMIN` default to `DB_HOST` and `DB_PORT` (the PgBouncer address) when not set, which prevents migrations and admin queries that require a direct superuser connection. Setting them explicitly routes those operations to Postgres while keeping ordinary queries through PgBouncer.

**Upgrading an existing install:**

No data migration is required. Run `docker compose ... up -d --build` with your usual Compose files; the PgBouncer container rebuilds its `userlist.txt` automatically. After the upgrade, test any external tools that connect through port 6432 and update their credentials to `app_user` if they were using `postgres`.

### Database image changes

The bundled Postgres image moves to the maintained pgvector image and is pinned by digest in `docker-compose.images.yaml`; the Compose files and the Helm chart use that pinned image rather than a floating tag.

For an existing data directory, the first `up` after upgrading runs the one-shot `postgres-extension-update` service before `setup`. It waits for the new server, brings the system catalogs and installed extensions (for example `vector`) up to date in every database, and logs each change; on a fresh volume or a repeat run it logs that there is nothing to do. It never touches an external database configured through `DB_HOST`.

To check the result:

```bash
docker compose -f docker-compose.prebuilt.base.yaml -f docker-compose.prebuilt.ce.yaml \
  --env-file server/.env --env-file .env.image logs postgres-extension-update
```

and, in each database, `SELECT extname, extversion FROM pg_extension;`.

If you run your own Postgres instead of the bundled one, run `ALTER EXTENSION vector UPDATE;` in each database that uses it after changing the server or pgvector version. If you have custom objects in the bundled database, review the [PostgreSQL 15 release notes](https://www.postgresql.org/docs/release/) for the minor versions between your previous and current server version.

## Additional Resources

- [Configuration Guide](configuration_guide.md)
- [Development Guide](development_guide.md)
- [Docker Compose Documentation](docker_compose.md)
- [Secrets Management](../security/secrets_management.md)
- [Entrypoint Scripts](entrypoint_scripts.md)
