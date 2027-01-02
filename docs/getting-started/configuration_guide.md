# Configuration Guide

This guide explains the configuration system used in the PSA platform, covering environment variables, secrets management, and Docker Compose configuration.

## Configuration Structure

The configuration system is organized into three main components:

1. Environment Variables (non-sensitive settings)
2. Docker Secrets (sensitive data)
3. Docker Compose Files (service configuration)

## Environment Variables

### File Structure

- `.env.example`: Template with all available variables
- `.env.development`: Development environment defaults
- `.env.production`: Production environment defaults

### Variable Categories

#### Application Settings (APP_*)
```
APP_NAME=PSA Platform
APP_ENV=development|production
APP_VERSION=1.0.0
APP_HOST=localhost
APP_PORT=3000
APP_EDITION=community|enterprise
APP_VERIFY_EMAIL=false
```

#### Database Settings (DB_*)
```
DB_TYPE=postgres  # Required: Must be "postgres"
DB_HOST=postgres
DB_PORT=5432
DB_NAME=server
DB_NAME_SERVER=server
DB_USER_ADMIN=postgres  # Required: Admin user for database operations
DB_USER_SERVER=app_user
DB_USER_HOCUSPOCUS=app_user
# DB_PASSWORD_ADMIN managed via Docker secrets
# DB_PASSWORD_SERVER managed via Docker secrets
# DB_PASSWORD_SUPERUSER managed via Docker secrets
```

#### Redis Settings (REDIS_*)
```
REDIS_HOST=redis
REDIS_PORT=6379
# REDIS_PASSWORD managed via Docker secrets
```

#### Logging Settings (LOG_*)
```
LOG_LEVEL=INFO  # Required: One of 'SYSTEM'|'TRACE'|'DEBUG'|'INFO'|'WARNING'|'ERROR'|'CRITICAL'
LOG_IS_FORMAT_JSON=false  # Required: Boolean
LOG_IS_FULL_DETAILS=false  # Required: Boolean
LOG_ENABLED_FILE_LOGGING=false
LOG_DIR_PATH=/app/server/logs
LOG_ENABLED_EXTERNAL_LOGGING=false
LOG_EXTERNAL_HTTP_HOST=
LOG_EXTERNAL_HTTP_PORT=
LOG_EXTERNAL_HTTP_PATH=
LOG_EXTERNAL_HTTP_LEVEL=
LOG_EXTERNAL_HTTP_TOKEN=
```

#### Email Settings (EMAIL_*)
System email is on whenever credentials are present: `RESEND_API_KEY` (Resend) or `EMAIL_HOST` (SMTP).
`EMAIL_ENABLE` is an optional off switch. Set `EMAIL_ENABLE=false` to disable system email even when
credentials are set; leave it unset otherwise. All of these settings are optional.
```
# EMAIL_ENABLE=false  # Optional: only "false" has an effect (disables system email)
EMAIL_FROM=noreply@example.com
EMAIL_HOST=smtp.example.com
EMAIL_PORT=587
EMAIL_USERNAME=noreply@example.com
# EMAIL_PASSWORD managed via Docker secrets
```

#### Application URL and authentication settings
```
NEXTAUTH_URL=http://localhost:3000  # Required: Valid URL - for production, must match your public domain
NEXT_PUBLIC_BASE_URL=http://localhost:3000  # Required by prebuilt Compose; use the same public origin
NEXTAUTH_SESSION_EXPIRES=86400  # Required: Number greater than 0
# NEXTAUTH_SECRET managed via Docker secrets
```

**Important**: For production deployments, `NEXTAUTH_URL` and
`NEXT_PUBLIC_BASE_URL` must match your actual public domain:
- Development: both use `http://localhost:3000`
- Production: both use `https://your-domain.com`

#### Cross-origin access for extensions
```
RUNNER_PUBLIC_BASE=https://runner.example.com   # The runner's origin is allowed automatically when this is an absolute URL
EXT_GATEWAY_ALLOWED_ORIGINS=                    # Optional: more origins for /api/ext/, comma-separated
EXT_PROXY_ALLOWED_ORIGINS=                      # Optional: more origins for /api/ext-proxy/, comma-separated
```

The server sends CORS headers only to the `NEXTAUTH_URL` origin and to the origin a
request arrived on. The settings above add origins for the two extension paths and
for nothing else. Each entry is an exact origin (`https://host[:port]`); wildcards are
not supported. A relative `RUNNER_PUBLIC_BASE` such as `/runner` adds no origin,
because the extension is then served from the application's own origin.

#### Reverse proxy host trust (TRUST_FORWARDED_HOST)
```
TRUST_FORWARDED_HOST=false  # Optional: set to true only behind a proxy that rewrites Host
```

By default the server takes the request host from the `Host` header and ignores
`X-Forwarded-Host`. Most reverse proxies can preserve `Host` (Caddy and Traefik do
by default; nginx needs `proxy_set_header Host $host;`), and then nothing needs to
be set. If your proxy has to rewrite `Host`, set `TRUST_FORWARDED_HOST=true` and
have the proxy send the original hostname in `X-Forwarded-Host`.

Because that header decides which tenant's branded client portal is served, only
enable it when every path to the server goes through a proxy that sets the header
itself and discards client-supplied values. Never enable it on a server that is
reachable without the proxy.

Custom client-portal domains on a self-hosted install depend on the server seeing
the original host. See the
[custom domain reverse proxy guide](../features/client-portal/custom-domain-reverse-proxy.md).

#### Deployment profile (DEPLOYMENT_PROFILE)
```
DEPLOYMENT_PROFILE=hosted  # Optional: 'hosted' (default) or 'appliance'
```

Community Edition never needs this setting. It exists for the Enterprise Edition
on-premise appliance, whose chart sets `appliance`. That profile bundles two
behaviors:

- Custom client-portal domains provision directly instead of through the hosted
  DNS and certificate workflow: a domain entered in Settings → Client Portal
  activates immediately and your proxy owns DNS, TLS, and routing. Community
  Edition always provisions this way.
- `X-Forwarded-Host` is trusted, exactly as with `TRUST_FORWARDED_HOST=true`.

The profile does not change the Microsoft 365 mailbox authority. That follows the
Microsoft profile's Tenant ID, as described in the
[Microsoft 365 setup guide](../inbound-email/setup/microsoft.md).

#### Crypto Settings (CRYPTO_*)
```
CRYPTO_SALT_BYTES=16
CRYPTO_ITERATION=100000
CRYPTO_KEY_LENGTH=64
CRYPTO_ALGORITHM=aes-256-gcm
# CRYPTO_KEY managed via Docker secrets
```

#### Hocuspocus Settings
```
HOCUSPOCUS_PORT=1234
# Browser-facing WebSocket URL. Must be NEXT_PUBLIC_* (read by client code,
# baked in at build time). In production the client auto-derives
# wss://<host>/hocuspocus and your reverse proxy must route /hocuspocus to
# the hocuspocus container on port 1234 — see setup_guide.md.
NEXT_PUBLIC_HOCUSPOCUS_URL=ws://localhost:1234
REQUIRE_HOCUSPOCUS=false  # Optional: Set to "true" to require hocuspocus
```

## Docker Secrets

### Secret Files

All sensitive data is stored in individual files in the `secrets/` directory:

```
secrets/
├── db_password_server
├── db_password_hocuspocus
├── postgres_password
├── db_password_admin
├── db_password_superuser
├── redis_password
├── email_password
├── crypto_key
├── token_secret_key
├── nextauth_secret
├── credential_encryption_key
├── google_oauth_client_id
└── google_oauth_client_secret
```

### Secret Management

1. Create secret files with secure values
2. Set proper permissions (chmod 600)
3. Never commit secrets to version control
4. Use different secrets per environment
5. Rotate secrets periodically

### Accessing Secrets

Secrets are mounted at `/run/secrets/<secret_name>` in containers:

```javascript
// Example of reading a secret in Node.js
const fs = require('fs');
const dbPassword = fs.readFileSync('/run/secrets/db_password_server', 'utf8');
```

## Docker Compose Configuration

### File Structure

```
docker-compose.base.yaml    # Base configuration
docker-compose.ce.yaml      # Community Edition config
docker-compose.ee.yaml      # Enterprise Edition config
docker-compose.prod.yaml    # Production overrides
```

### Base Configuration (docker-compose.base.yaml)

Contains:
- Common service definitions
- Shared network configuration
- Volume definitions
- Secret declarations
- Environment variable anchors

### Edition-Specific Configuration

#### Community Edition (docker-compose.ce.yaml)
- Extends base services
- Sets CE-specific paths
- Configures standard features

#### Enterprise Edition (docker-compose.ee.yaml)
- Extends base services
- Sets EE-specific paths
- Adds enterprise features
- Configures advanced settings

### Production Overrides (docker-compose.prod.yaml)

Additional settings for production:
- Resource limits
- Restart policies
- Logging configuration
- Health check settings

## Service-Specific Configuration

### PostgreSQL
- Database initialization
- User creation
- Permission settings
- Performance tuning

### Redis
- Persistence configuration
- Memory settings
- Security options

## MSP Onboarding Checklist Signals

The MSP dashboard surfaces a persistent onboarding drawer and quick-start cards so operators can see which critical services are configured. The data pipeline is intentionally lightweight and reuses existing server actions.

| Step | Server signal | Completion logic |
| --- | --- | --- |
| Identity & SSO | `server/src/lib/actions/onboarding-progress.ts` pulls provider state from `@ee/lib/auth/providerConfig` and counts linked accounts via `user_auth_accounts` in the admin DB. | Complete when at least one OAuth provider is configured **and** any MSP user has a linked Google, Microsoft, or Keycloak identity. Keycloak / OpenID Connect is available in all editions; Google and Microsoft are Enterprise Edition only. |
| Client portal domain | `getPortalDomainStatusAction` (`server/src/lib/actions/tenant-actions/portalDomainActions.ts`). | Complete when the returned status is `active`; DNS/certificate failures set the step to `blocked` with the upstream status message. |
| Data import | `listImportJobs` (`server/src/lib/actions/import-actions/importActions.ts`). | Complete after any import job reaches `completed`. Preview/processing jobs surface `in_progress`, while failed/cancelled jobs populate the blocker message. |
| Calendar sync | `getCalendarProviders` (`server/src/lib/actions/calendarActions.ts`). | Complete when any provider is `active` and `connection_status === 'connected'`. Errors bubble up via `provider.error_message`. |
| Managed email domain | `@ee/lib/actions/email-actions/managedDomainActions.ts`. | Complete when at least one managed domain row is `verified`. Pending rows show `in_progress`; failures include the Resend workflow error message. |

The aggregation action normalizes each upstream response into `OnboardingStepServerState` objects and is consumed by `useOnboardingProgress` (`server/src/components/dashboard/hooks/useOnboardingProgress.tsx`). The hook emits `posthog.capture('onboarding_step_completed')` when any step transitions into `complete`, and the dashboard CTA buttons fire `onboarding_step_cta_clicked` events with the `step_id` and UI surface (`quick_start` or `checklist`).

To add a new onboarding step:

1. Update `server/src/lib/actions/onboarding-progress.ts` to fetch the new signal and include it in the `steps` array.
2. Extend `STEP_DEFINITIONS` inside `useOnboardingProgress` so both the quick-start grid and checklist can render the new metadata.
3. Provide a stable settings route in the new definition so the CTA knows where to send admins.
- Backup configuration

### Hocuspocus
- WebSocket settings
- Authentication
- Collaboration features
- Performance options
- Optional dependency (controlled by REQUIRE_HOCUSPOCUS)

### Main Server
- API configuration
- File storage settings
- Session management
- Security options
- Environment validation

## Configuration Best Practices

1. **Environment Variables**
   - Use clear, descriptive names
   - Group related variables
   - Document all options
   - Set sensible defaults
   - Validate required variables

2. **Secrets**
   - Use strong, unique values
   - Rotate regularly
   - Limit access scope
   - Monitor usage

3. **Docker Compose**
   - Keep configurations DRY
   - Use YAML anchors
   - Document overrides
   - Test all combinations

4. **Security**
   - Encrypt sensitive data
   - Use least privilege
   - Implement access controls
   - Regular security audits

## Validation and Testing

### Environment Variables
```bash
# Validate environment file
./scripts/validate-env.sh

# Test configuration
./scripts/test-config.sh
```

### Secrets
```bash
# Verify secret files
./scripts/check-secrets.sh

# Test secret access
./scripts/test-secrets.sh
```

### Docker Compose
```bash
# Validate compose files
docker compose config

# Test configurations
./scripts/test-compose.sh
```

## Troubleshooting

### Common Issues

1. **Missing Environment Variables**
   - Check .env file exists
   - Verify variable names
   - Compare with .env.example
   - Check validation rules:
     - DB_TYPE must be "postgres"
     - LOG_LEVEL must be valid enum value
     - EMAIL_PORT must be > 0
     - Email addresses must be valid
     - URLs must be valid

2. **Secret Access Problems**
   - Verify file permissions
   - Check file existence
   - Validate secret content
   - Check secret paths in Docker Compose

3. **Compose Configuration Errors**
   - Validate YAML syntax
   - Check service names
   - Verify file paths
   - Check service dependencies

4. **Hocuspocus Issues**
   - Check REQUIRE_HOCUSPOCUS setting
   - Verify service availability
   - Check connection timeout settings
   - Validate WebSocket configuration

### Debug Tools

```bash
# Check environment
docker compose config

# Verify secrets
ls -l secrets/

# Test service config
docker compose up <service> --build

# Check service logs
docker compose logs <service>
```

## Maintenance

1. Regular tasks:
   - Rotate secrets
   - Update configurations
   - Review settings
   - Audit access
   - Validate environment variables

2. Updates:
   - Check for changes
   - Test new configs
   - Update documentation
   - Communicate changes
   - Verify validation rules

## Additional Resources

- [Setup Guide](setup_guide.md)
- [Development Guide](development_guide.md)
- [Docker Compose Docs](docker_compose.md)
- [Secrets Management](../security/secrets_management.md)
