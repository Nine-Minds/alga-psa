FROM node:22-bookworm-slim AS builder

# Install required system dependencies
RUN apt-get update && apt-get install -y \
    postgresql-client \
    redis-tools \
    curl \
    bash \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install global TypeScript and build tools
RUN npm install -g typescript @types/node tsc-alias

# Copy base configuration and root package files for workspace setup
COPY tsconfig.base.json ./
COPY tsconfig.json ./
COPY package.json package-lock.json ./

# Copy all workspace package.json files to set up the dependency tree
COPY ee/packages/workflows/package.json ./ee/packages/workflows/
COPY ee/temporal-workflows/package.json ./ee/temporal-workflows/
COPY ee/server/package.json ./ee/server/
COPY packages/ee/package.json ./packages/ee/
COPY shared/package.json ./shared/
COPY services/workflow-worker/package.json ./services/workflow-worker/
COPY server/package.json ./server/
COPY packages/core/package.json ./packages/core/
COPY packages/authorization/package.json ./packages/authorization/
COPY packages/db/package.json ./packages/db/
COPY packages/event-bus/package.json ./packages/event-bus/
COPY packages/event-schemas/package.json ./packages/event-schemas/
COPY packages/formatting/package.json ./packages/formatting/
COPY packages/marketing/package.json ./packages/marketing/
COPY packages/portal-shared/package.json ./packages/portal-shared/
COPY packages/storage/package.json ./packages/storage/
COPY packages/types/package.json ./packages/types/
COPY packages/ui/package.json ./packages/ui/

# Include the selected workspaces' transitive local dependencies before npm
# resolves them; the later source COPY cannot repair missing install inputs.
COPY packages/assets/package.json ./packages/assets/
COPY packages/auth/package.json ./packages/auth/
COPY packages/billing/package.json ./packages/billing/
COPY packages/block-content/package.json ./packages/block-content/
COPY packages/clients/package.json ./packages/clients/
COPY packages/co-managed/package.json ./packages/co-managed/
COPY packages/conversations/package.json ./packages/conversations/
COPY packages/documents/package.json ./packages/documents/
COPY packages/email/package.json ./packages/email/
COPY packages/integrations/package.json ./packages/integrations/
COPY packages/inventory/package.json ./packages/inventory/
COPY packages/jobs/package.json ./packages/jobs/
COPY packages/licensing/package.json ./packages/licensing/
COPY packages/list-views/package.json ./packages/list-views/
COPY packages/migration-connectors/package.json ./packages/migration-connectors/
COPY packages/migration-sdk/package.json ./packages/migration-sdk/
COPY packages/migration-sources/package.json ./packages/migration-sources/
COPY packages/migration-spec/package.json ./packages/migration-spec/
COPY packages/notifications/package.json ./packages/notifications/
COPY packages/opportunities/package.json ./packages/opportunities/
COPY packages/predicates/package.json ./packages/predicates/
COPY packages/projects/package.json ./packages/projects/
COPY packages/reference-data/package.json ./packages/reference-data/
COPY packages/reporting/package.json ./packages/reporting/
COPY packages/scheduling/package.json ./packages/scheduling/
COPY packages/search/package.json ./packages/search/
COPY packages/sla/package.json ./packages/sla/
COPY packages/tags/package.json ./packages/tags/
COPY packages/tenancy/package.json ./packages/tenancy/
COPY packages/tickets/package.json ./packages/tickets/
COPY packages/user-composition/package.json ./packages/user-composition/
COPY packages/users/package.json ./packages/users/
COPY packages/validation/package.json ./packages/validation/
COPY packages/workflow-inference/package.json ./packages/workflow-inference/
COPY packages/workflow-streams/package.json ./packages/workflow-streams/

# Install dependencies for required workspaces (shared, worker, server, and required @alga-psa/* deps)
# Skip puppeteer Chrome download to save disk space
RUN npm config set legacy-peer-deps true && PUPPETEER_SKIP_DOWNLOAD=true npm install --include-workspace-root \
  --workspace=@alga-psa/workflows \
  --workspace=temporal-workflows \
  --workspace=sebastian-ee \
  --workspace=@alga-psa/ee-stubs \
  --workspace=@alga-psa/shared \
  --workspace=workflow-worker \
  --workspace=server \
  --workspace=@alga-psa/core \
  --workspace=@alga-psa/authorization \
  --workspace=@alga-psa/db \
  --workspace=@alga-psa/event-bus \
  --workspace=@alga-psa/event-schemas \
  --workspace=@alga-psa/formatting \
  --workspace=@alga-psa/marketing \
  --workspace=@alga-psa/portal-shared \
  --workspace=@alga-psa/storage \
  --workspace=@alga-psa/types \
  --workspace=@alga-psa/validation \
  --workspace=@alga-psa/email \
  --workspace=@alga-psa/opportunities \
  --workspace=@alga-psa/predicates \
  --workspace=@alga-psa/ui

# Copy source code for shared + server workspaces
COPY ee/packages/workflows/ ./ee/packages/workflows/
COPY ee/packages/avalara/ ./ee/packages/avalara/
COPY ee/packages/salesbuildr/ ./ee/packages/salesbuildr/
COPY ee/packages/email-conversations/ ./ee/packages/email-conversations/
COPY ee/temporal-workflows/ ./ee/temporal-workflows/
COPY ee/server/ ./ee/server/
COPY shared/ ./shared/
COPY server/ ./server/
COPY packages/ ./packages/

# Build core workspace dependencies that export dist artifacts consumed by runtime packages.
# Predicates must build first: types and shared/workflow/runtime import it via dist/.
WORKDIR /app/packages/predicates
RUN npm run build

WORKDIR /app/packages/core
RUN npm run build

WORKDIR /app/packages/types
RUN npm run build

WORKDIR /app/packages/db
RUN npm run build
# packages/db currently emits under dist/db/src when built in the worker image because
# it compiles path-mapped sources from the monorepo. Normalize the output to the
# package.json exports expected by Node at runtime.
RUN if [ -d dist/db/src ]; then cp -R dist/db/src/. dist/; fi \
  && tsc-alias -p tsconfig.json -f --resolve-full-paths

WORKDIR /app/packages/authorization
RUN npm run build

WORKDIR /app/packages/formatting
RUN npm run build

WORKDIR /app/packages/validation
RUN npm run build

WORKDIR /app/packages/storage
RUN npm run build

# Build event schemas (required by workflow streams runtime)
WORKDIR /app/packages/event-schemas
RUN npm run build

# Build event bus (required by shared)
WORKDIR /app/packages/event-bus
RUN npm run build

WORKDIR /app/packages/marketing
RUN npm run build

# Build shared workspace first (server is only referenced for type imports)
WORKDIR /app/shared
RUN npm run build

# Build @alga-psa/email so runtime and temporal-workflows build checks resolve dist/ exports (e.g. renderEmailTemplate).
WORKDIR /app/packages/email
RUN npm run build

# The scheduled renewal/whitespace generators are dynamically imported from
# @alga-psa/opportunities/lib/generators/runGenerators at runtime, which resolves
# through the exports map into dist/. Without this build the action fails with
# "Cannot find module".
WORKDIR /app/packages/opportunities
RUN npm run build

# Build workflow package dist so Temporal-authored modules can resolve runtime exports.
WORKDIR /app/ee/packages/workflows
RUN npm run build

# Build temporal workflows so workflow-worker can host authored queue polling.
WORKDIR /app/ee/temporal-workflows
RUN npm run build

# Copy workflow worker source code and build
WORKDIR /app/services/workflow-worker
COPY services/workflow-worker/ ./
RUN npm run build

# Copy and make entrypoint executable
COPY services/workflow-worker/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# Trim build-time-only bulk HERE (in the builder), so the runtime COPY below
# captures the already-trimmed tree — deleting after the COPY would not reclaim
# space. server/ is type-imports-only at build; the worker's dist never loads it.
RUN rm -rf /app/server /app/node_modules/server \
    && npm cache clean --force 2>/dev/null || true

# ---------------------------------------------------------------------------
# Runtime stage: a fresh image with only what the worker needs at runtime.
# The builder above keeps every workspace's source + devDeps + intermediate
# layers (~10GB). The worker runs `node dist/.../index.js`, which resolves
# @alga-psa/* via node_modules -> packages/*/dist, and does NOT load server/
# (build-time type imports only) or the UI/build libs. Copying the final /app
# into a clean stage drops the intermediate layers; removing server/ source
# reclaims ~2GB more.
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y \
    postgresql-client \
    redis-tools \
    curl \
    bash \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=builder /app /app

ENV NODE_ENV=production

# Run as the unprivileged node user (uid 1000). The /app tree stays root-owned
# and read-only to the process. /run/secrets must be owned by the running uid so
# the filesystem secret provider can write tenant secrets below it, and
# /data/files is the local file-storage root (mount the files volume here).
RUN install -d -o 1000 -g 1000 -m 0700 /run/secrets && \
    install -d -o 1000 -g 1000 -m 0755 /data/files

USER 1000:1000

ENTRYPOINT ["/app/entrypoint.sh"]
