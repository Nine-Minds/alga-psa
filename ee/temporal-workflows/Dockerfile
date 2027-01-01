FROM node:22-bookworm AS base
ARG TARGETARCH

# Install system dependencies
RUN apt-get update && apt-get install -y \
    ca-certificates \
    curl \
    git \
    && rm -rf /var/lib/apt/lists/*

RUN case "$TARGETARCH" in amd64|arm64) ;; *) echo "Unsupported kubectl architecture" >&2; exit 1 ;; esac \
    && curl -fsSL "https://dl.k8s.io/release/$(curl -fsSL https://dl.k8s.io/release/stable.txt)/bin/linux/${TARGETARCH}/kubectl" -o /usr/local/bin/kubectl \
    && chmod +x /usr/local/bin/kubectl

WORKDIR /app
ENV NODE_PATH=/app/shared/node_modules
ENV EDITION=enterprise
# The image does not copy the repository .npmrc; peers such as openai@4 still declare zod 3.
ENV NPM_CONFIG_LEGACY_PEER_DEPS=true

COPY shared/ /app/shared
COPY packages/ /app/packages/
COPY server/src/ /app/server/src/
COPY server/package.json /app/server/package.json
COPY ee/server/src/ /app/ee/server/src/
COPY ee/packages/workflows/package.json /app/ee/packages/workflows/package.json
COPY ee/temporal-workflows/package*.json /app/ee/temporal-workflows/
COPY ee/temporal-workflows/scripts/verify-oauth-runtime.mjs /app/ee/temporal-workflows/scripts/verify-oauth-runtime.mjs
COPY ee/temporal-workflows/scripts/verify-conversion-worker.mjs /app/ee/temporal-workflows/scripts/verify-conversion-worker.mjs
COPY tsconfig.base.json /app/tsconfig.base.json
COPY tsconfig.json /app/tsconfig.json

WORKDIR /app/packages/integrations
RUN npm install --ignore-scripts --legacy-peer-deps

WORKDIR /app/ee/temporal-workflows
# Install global build tooling required by shared package scripts
RUN npm install -g typescript
# Install dependencies (skip prepare scripts to avoid building shared during base stage)
RUN npm install --ignore-scripts --legacy-peer-deps

# Development stage
FROM base AS development

# First, we need to copy and build shared
# Note: This assumes the Docker build context is set to project root
# with -f ee/temporal-workflows/Dockerfile
WORKDIR /app/shared
RUN npm install
RUN npm run build
RUN npm run build

# Now build temporal-workflows
WORKDIR /app
COPY ee/temporal-workflows/ /app/ee/temporal-workflows/
COPY ee/packages/workflows/ /app/ee/packages/workflows/
COPY ee/packages/avalara/ /app/ee/packages/avalara/
COPY ee/packages/salesbuildr/ /app/ee/packages/salesbuildr/
COPY ee/packages/email-conversations/ /app/ee/packages/email-conversations/
# Provide source files referenced via TS path aliases
COPY packages/ /app/packages/
COPY package*.json /app/
COPY .npmrc /app/

WORKDIR /app/ee/temporal-workflows
# Ensure tsc-alias is available for the build
RUN npm install
WORKDIR /app
RUN npm install --ignore-scripts --workspaces=false --legacy-peer-deps \
    && npm install --no-save --workspaces=false openai@^4.104.0

# Onboarding seeds are loaded dynamically at runtime and import @alga-psa/db
# through its package exports. Build the package and its runtime dependency so
# those exports exist in the production image; the Temporal TypeScript build
# cannot discover this dynamic import on its own.
WORKDIR /app/packages/core
RUN npm run build

WORKDIR /app/packages/db
RUN npm run build

# Build event-schemas (imported at runtime by shared/workflow/streams)
WORKDIR /app/packages/event-schemas

RUN npx tsup

# Build the remaining runtime packages imported by @alga-psa/email's root
# bundle. Marketing sequence activities load TenantEmailService from that
# bundle, so these package exports must exist in the final worker image.
WORKDIR /app/packages/types
RUN npx tsup

WORKDIR /app/packages/event-bus
RUN npx tsup

# Quote terms normalization in shared/worker dist resolves formatting through
# its package exports. npm builds here do not run Nx dependency targets.
WORKDIR /app/packages/formatting
RUN npm run build

# Build @alga-psa/workflows (dist/lib/*.mjs required at runtime)
WORKDIR /app/ee/packages/workflows
RUN npx tsup

# Build @alga-psa/jobs (dist/lib/handlers/*.mjs + dist/lib/fanout/index.mjs
# required at runtime by the job + maintenance-fanout activities)
WORKDIR /app/packages/jobs
RUN npx tsup

# Build @alga-psa/core and @alga-psa/db. The worker's own TS compiles to
# self-contained relative imports (tsc-alias), but the onboarding seeds
# dynamic-import '@alga-psa/db' per seed file, resolving it through the
# node_modules symlink -> /app/packages/db — so its dist/ must exist (missing
# db/dist broke tenant provisioning in prod: run_onboarding_seeds
# ERR_MODULE_NOT_FOUND). core builds first: db's dist imports
# @alga-psa/core/secrets and /logger at runtime.
# Known-latent, deliberately NOT built here (never hit in prod traffic): the
# shared/dist and @alga-psa/workflows runtime bundles also carry lazy bare
# imports of @alga-psa/{event-bus,authorization,types}. If one of those paths
# ever fires ERR_MODULE_NOT_FOUND, add the same two lines for it.
WORKDIR /app/packages/core
RUN npm install --ignore-scripts && npm run build
WORKDIR /app/packages/db
RUN npm install --ignore-scripts && npm run build

# storage before email: email/dist imports @alga-psa/storage/{models/storage,
# StorageProviderFactory} to attach the branded header logo, and the marketing
# export check below loads the email index.
WORKDIR /app/packages/storage
RUN npm install --ignore-scripts && npm run build

WORKDIR /app/packages/email
RUN npm install --ignore-scripts && npm run build

WORKDIR /app/packages/marketing
RUN npm install --ignore-scripts && npm run build

WORKDIR /app/ee/temporal-workflows
RUN npm run build

# Copy onboarding seeds after build
COPY ee/server/seeds/onboarding /app/ee/temporal-workflows/dist/seeds/onboarding
# The permission seeds require the catalog at runtime through
# seeds/onboarding/lib/permissionCatalog.cjs, which resolves this packaged path
# when the source checkout is absent. tenantDb.cjs travels with it: the catalog
# modules require it as ../tenantDb.cjs.
COPY server/migrations/utils/permissions /app/ee/temporal-workflows/dist/seeds/permissions
# Edition contributions to the catalog (loaded from ./contributions when packaged).
COPY ee/server/permission-catalog /app/ee/temporal-workflows/dist/seeds/permissions/contributions
COPY server/migrations/utils/tenantDb.cjs /app/ee/temporal-workflows/dist/seeds/tenantDb.cjs

# Verify seeds were copied (debug step)
RUN ls -la /app/ee/temporal-workflows/dist/seeds/onboarding || echo "Seeds directory not found"

RUN cd /app/ee/temporal-workflows && node -e "const { syncPermissionCatalog } = require('./dist/seeds/permissions/syncPermissionCatalog.cjs'); const { ACTIVE_PERMISSIONS } = require('./dist/seeds/permissions/catalog.cjs'); if (typeof syncPermissionCatalog !== 'function' || ACTIVE_PERMISSIONS.length === 0) throw new Error('packaged permission catalog is incomplete')"

# Prebuilt dist stage for parity/runtime validation builds.
FROM base AS prebuilt

COPY ee/temporal-workflows/dist /app/ee/temporal-workflows/dist
COPY ee/server/seeds/onboarding /app/ee/temporal-workflows/dist/seeds/onboarding
COPY server/migrations/utils/permissions /app/ee/temporal-workflows/dist/seeds/permissions
# Edition contributions to the catalog (loaded from ./contributions when packaged).
COPY ee/server/permission-catalog /app/ee/temporal-workflows/dist/seeds/permissions/contributions
COPY server/migrations/utils/tenantDb.cjs /app/ee/temporal-workflows/dist/seeds/tenantDb.cjs

RUN ls -la /app/ee/temporal-workflows/dist/seeds/onboarding || echo "Seeds directory not found in prebuilt stage"

# Validate the prebuilt worker artifact's adjacent CommonJS runtime dependency.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('./dist/packages/co-managed/src/upgradePurchase.js'); if (m.CO_MANAGED_UPGRADE_PURCHASE_STATES?.length !== 5 || !m.CO_MANAGED_UPGRADE_PENDING_STATES?.includes('payment_failed')) throw new Error('co-managed purchase runtime artifact is incomplete')"

RUN cd /app/ee/temporal-workflows && node -e "const { syncPermissionCatalog } = require('./dist/seeds/permissions/syncPermissionCatalog.cjs'); const { ACTIVE_PERMISSIONS } = require('./dist/seeds/permissions/catalog.cjs'); if (typeof syncPermissionCatalog !== 'function' || ACTIVE_PERMISSIONS.length === 0) throw new Error('packaged permission catalog is incomplete')"

# Production image from prebuilt artifacts (skips in-container TypeScript compilation).
FROM base AS production-prebuilt

COPY --from=prebuilt /app/ee/temporal-workflows/dist /app/ee/temporal-workflows/dist
COPY --from=prebuilt /app/packages/marketing/dist /app/packages/marketing/dist
# Copy integrations node_modules to both locations for module resolution
COPY --from=base /app/packages/integrations/node_modules /app/packages/integrations/node_modules
COPY --from=base /app/packages/integrations/node_modules /app/ee/temporal-workflows/dist/packages/integrations/node_modules
# Expose all local monorepo packages under @alga-psa/* for runtime resolution.
RUN mkdir -p /app/node_modules/@alga-psa \
    && for pkg in /app/packages/*; do \
      name="$(basename "$pkg")"; \
      ln -sfn "$pkg" "/app/node_modules/@alga-psa/$name"; \
    done \
    && ln -sfn /app/ee/temporal-workflows/node_modules /app/packages/node_modules

RUN ls -la /app/ee/temporal-workflows/dist/seeds/onboarding || echo "Seeds directory not found in prebuilt production stage"

RUN cd /app/ee/temporal-workflows && node -e "const { syncPermissionCatalog } = require('./dist/seeds/permissions/syncPermissionCatalog.cjs'); const { ACTIVE_PERMISSIONS } = require('./dist/seeds/permissions/catalog.cjs'); if (typeof syncPermissionCatalog !== 'function' || ACTIVE_PERMISSIONS.length === 0) throw new Error('packaged permission catalog is incomplete')"

# Same runtime-resolution guard as the production stage: the prebuilt path
# relies on packages/*/dist arriving via the build context (.dockerignore
# whitelist) — fail the build here rather than in prod if they didn't.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('@alga-psa/db'); if (typeof m.tenantDb !== 'function') throw new Error('@alga-psa/db loaded but tenantDb missing')"

RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('@alga-psa/email/providerConfig'); if (typeof m.createDefaultProviderConfig !== 'function') throw new Error('@alga-psa/email/providerConfig loaded but createDefaultProviderConfig missing')"

RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const posts = await import('@alga-psa/marketing/lib/posts'); const sequences = await import('@alga-psa/marketing/lib/sequences'); if (typeof posts.flipDuePostsInternal !== 'function' || typeof posts.expireStaleTargetsInternal !== 'function' || typeof sequences.sendDueSequenceStepsInternal !== 'function') throw new Error('@alga-psa/marketing runtime exports are incomplete')"

# Shared source is compiled into the worker's dist tree, so its bare imports
# must resolve from the worker image rather than shared/node_modules.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('./dist/shared/services/email/inboundEmailSourceStager.js'); if (typeof m.parseStagedMimeIntoEmailDetails !== 'function') throw new Error('inbound email source stager runtime export is missing')"

RUN cd /app/ee/temporal-workflows && node scripts/verify-oauth-runtime.mjs

# migration_prepare runs natively in this worker: its compiled graph must load
# (storage, migration-spec, the inventory currency lookup) and its conversion
# thread must be able to reach the connector sources this image carries. Both
# fail the build here rather than a tenant's import.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('./dist/packages/jobs/src/lib/handlers/migrationPrepareHandler.js'); if (typeof m.handleMigrationPrepareJob !== 'function') throw new Error('migration prepare handler runtime export is missing')"
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('./dist/packages/jobs/src/lib/handlers/migrationApplyHandler.js'); if (typeof m.handleMigrationApplyJob !== 'function') throw new Error('migration apply handler runtime export is missing')"
COPY ee/temporal-workflows/scripts/lib-runtime-graph.mjs ee/temporal-workflows/scripts/verify-migration-build.mjs ee/temporal-workflows/scripts/verify-salesbuildr-build.mjs ee/temporal-workflows/scripts/verify-avalara-build.mjs /app/ee/temporal-workflows/scripts/
RUN cd /app/ee/temporal-workflows && node scripts/verify-migration-build.mjs
# salesbuildr-sync runs natively in this worker as well.
RUN cd /app/ee/temporal-workflows && node scripts/verify-salesbuildr-build.mjs
# The Avalara tax provider loads in this worker too.
RUN cd /app/ee/temporal-workflows && node scripts/verify-avalara-build.mjs

RUN cd /app/ee/temporal-workflows && node scripts/verify-conversion-worker.mjs

# Quote terms must resolve their formatting dependency from the final image,
# including the prebuilt path where .dockerignore controls which dist files ship.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const { prepareQuoteTermsForDb } = await import('./dist/shared/lib/quoteTerms.js'); const blocks = [{ type: 'paragraph', content: [{ type: 'text', text: 'Terms' }] }]; const result = prepareQuoteTermsForDb({ terms_and_conditions_block: blocks }); if (result.terms_and_conditions !== 'Terms' || JSON.parse(result.terms_and_conditions_block)[0].type !== 'paragraph') throw new Error('quote terms runtime serialization failed')"

# packages/licensing source is compiled INTO this dist tree, so every import
# reachable from its root must be resolvable from here at runtime. file: deps
# install as symlinks WITHOUT their own dependencies, so a bare third-party
# import ships as a startup ERR_MODULE_NOT_FOUND (jsonwebtoken, then a root
# re-export of the Next-only actions, each crash-looped prod workers) — link
# the whole compiled root graph now to fail the build instead.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "await import('./dist/packages/licensing/src/index.js')"

RUN groupadd -r temporal && useradd -r -g temporal temporal
RUN chown -R temporal:temporal /app
USER temporal

WORKDIR /app/ee/temporal-workflows

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.HEALTH_CHECK_PORT || '8080') + '/ready', { redirect: 'error', signal: AbortSignal.timeout(5000) }).then(r => { if (r.status !== 200) process.exitCode = 1; }).catch(() => { process.exitCode = 1; })"

EXPOSE 8080

CMD ["node", "dist/ee/temporal-workflows/src/worker.js"]

# Production stage
FROM base AS production

# Copy built shared module
COPY --from=development /app/shared /app/shared

# Copy built temporal-workflows
COPY --from=development /app/ee/temporal-workflows/dist /app/ee/temporal-workflows/dist
COPY --from=development /app/ee/temporal-workflows/node_modules /app/ee/temporal-workflows/node_modules
COPY --from=development /app/ee/packages/workflows /app/ee/packages/workflows
# Copy package exports used by dynamically loaded onboarding seeds.
COPY --from=development /app/packages/core/dist /app/packages/core/dist
COPY --from=development /app/packages/db/dist /app/packages/db/dist
COPY --from=development /app/packages/email/dist /app/packages/email/dist
COPY --from=development /app/packages/marketing/dist /app/packages/marketing/dist
# Copy event-schemas dist (runtime dependency of shared/workflow/streams)
COPY --from=development /app/packages/event-schemas/dist /app/packages/event-schemas/dist
# Copy the runtime package exports loaded by @alga-psa/email.
COPY --from=development /app/packages/types/dist /app/packages/types/dist
COPY --from=development /app/packages/event-bus/dist /app/packages/event-bus/dist
COPY --from=development /app/packages/formatting/dist /app/packages/formatting/dist
# email/dist imports @alga-psa/storage/{models/storage,StorageProviderFactory}
# to attach the branded header logo inline.
COPY --from=development /app/packages/storage/dist /app/packages/storage/dist
# Copy the runtime-resolved @alga-psa package dists built above (base-stage
# packages/ came from the build context, where .dockerignore strips **/dist)
COPY --from=development /app/packages/core/dist /app/packages/core/dist
COPY --from=development /app/packages/db/dist /app/packages/db/dist
# Copy integrations node_modules to both locations for module resolution
COPY --from=development /app/packages/integrations/node_modules /app/packages/integrations/node_modules
COPY --from=development /app/packages/integrations/node_modules /app/ee/temporal-workflows/dist/packages/integrations/node_modules
# Expose all local monorepo packages under @alga-psa/* for runtime resolution.
RUN mkdir -p /app/node_modules/@alga-psa /app/ee/temporal-workflows/node_modules/@alga-psa \
    && for pkg in /app/packages/*; do \
      name="$(basename "$pkg")"; \
      ln -sfn "$pkg" "/app/node_modules/@alga-psa/$name"; \
    done \
    && ln -sfn /app/ee/packages/workflows /app/node_modules/@alga-psa/workflows \
    && ln -sfn /app/ee/packages/workflows /app/ee/temporal-workflows/node_modules/@alga-psa/workflows \
    && ln -sfn /app/ee/temporal-workflows/node_modules /app/packages/node_modules

# Verify seeds are present in production stage
RUN ls -la /app/ee/temporal-workflows/dist/seeds/onboarding || echo "Seeds directory not found in production stage"

RUN cd /app/ee/temporal-workflows && node -e "const { syncPermissionCatalog } = require('./dist/seeds/permissions/syncPermissionCatalog.cjs'); const { ACTIVE_PERMISSIONS } = require('./dist/seeds/permissions/catalog.cjs'); if (typeof syncPermissionCatalog !== 'function' || ACTIVE_PERMISSIONS.length === 0) throw new Error('packaged permission catalog is incomplete')"

# Fail the build if the runtime-resolved db package can't load the way the
# onboarding seeds load it (dynamic import from node_modules). Missing
# packages/db/dist shipped silently and broke prod tenant provisioning.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('@alga-psa/db'); if (typeof m.tenantDb !== 'function') throw new Error('@alga-psa/db loaded but tenantDb missing')"

RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('@alga-psa/email/providerConfig'); if (typeof m.createDefaultProviderConfig !== 'function') throw new Error('@alga-psa/email/providerConfig loaded but createDefaultProviderConfig missing')"

RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const posts = await import('@alga-psa/marketing/lib/posts'); const sequences = await import('@alga-psa/marketing/lib/sequences'); if (typeof posts.flipDuePostsInternal !== 'function' || typeof posts.expireStaleTargetsInternal !== 'function' || typeof sequences.sendDueSequenceStepsInternal !== 'function') throw new Error('@alga-psa/marketing runtime exports are incomplete')"

# Catch missing bare dependencies imported by shared code compiled into the
# worker's dist tree before the image can be deployed.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('./dist/shared/services/email/inboundEmailSourceStager.js'); if (typeof m.parseStagedMimeIntoEmailDetails !== 'function') throw new Error('inbound email source stager runtime export is missing')"

RUN cd /app/ee/temporal-workflows && node scripts/verify-oauth-runtime.mjs

# migration_prepare runs natively in this worker: its compiled graph must load
# (storage, migration-spec, the inventory currency lookup) and its conversion
# thread must be able to reach the connector sources this image carries. Both
# fail the build here rather than a tenant's import.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('./dist/packages/jobs/src/lib/handlers/migrationPrepareHandler.js'); if (typeof m.handleMigrationPrepareJob !== 'function') throw new Error('migration prepare handler runtime export is missing')"
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const m = await import('./dist/packages/jobs/src/lib/handlers/migrationApplyHandler.js'); if (typeof m.handleMigrationApplyJob !== 'function') throw new Error('migration apply handler runtime export is missing')"
COPY ee/temporal-workflows/scripts/lib-runtime-graph.mjs ee/temporal-workflows/scripts/verify-migration-build.mjs ee/temporal-workflows/scripts/verify-salesbuildr-build.mjs ee/temporal-workflows/scripts/verify-avalara-build.mjs /app/ee/temporal-workflows/scripts/
RUN cd /app/ee/temporal-workflows && node scripts/verify-migration-build.mjs
# salesbuildr-sync runs natively in this worker as well.
RUN cd /app/ee/temporal-workflows && node scripts/verify-salesbuildr-build.mjs
# The Avalara tax provider loads in this worker too.
RUN cd /app/ee/temporal-workflows && node scripts/verify-avalara-build.mjs

RUN cd /app/ee/temporal-workflows && node scripts/verify-conversion-worker.mjs

# Quote terms must resolve their formatting dependency from the final image,
# including the prebuilt path where .dockerignore controls which dist files ship.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "const { prepareQuoteTermsForDb } = await import('./dist/shared/lib/quoteTerms.js'); const blocks = [{ type: 'paragraph', content: [{ type: 'text', text: 'Terms' }] }]; const result = prepareQuoteTermsForDb({ terms_and_conditions_block: blocks }); if (result.terms_and_conditions !== 'Terms' || JSON.parse(result.terms_and_conditions_block)[0].type !== 'paragraph') throw new Error('quote terms runtime serialization failed')"

# packages/licensing source is compiled INTO this dist tree, so every import
# reachable from its root must be resolvable from here at runtime. file: deps
# install as symlinks WITHOUT their own dependencies, so a bare third-party
# import ships as a startup ERR_MODULE_NOT_FOUND (jsonwebtoken, then a root
# re-export of the Next-only actions, each crash-looped prod workers) — link
# the whole compiled root graph now to fail the build instead.
RUN cd /app/ee/temporal-workflows && node --input-type=module -e "await import('./dist/packages/licensing/src/index.js')"

# Create non-root user
RUN groupadd -r temporal && useradd -r -g temporal temporal
RUN chown -R temporal:temporal /app
USER temporal

WORKDIR /app/ee/temporal-workflows

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.HEALTH_CHECK_PORT || '8080') + '/ready', { redirect: 'error', signal: AbortSignal.timeout(5000) }).then(r => { if (r.status !== 200) process.exitCode = 1; }).catch(() => { process.exitCode = 1; })"

# Expose health check port
EXPOSE 8080

# Default command runs the worker
CMD ["node", "dist/ee/temporal-workflows/src/worker.js"]
