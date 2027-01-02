# Dockerfile for using pre-built EE artifacts
# Designed for Argo workflows and CI systems that build separately
# Expects .next, dist, shared/dist to exist locally with EE features included

# Pin to the production-known-good Node runtime. node:alpine floated to Node 26.2.0
# and broke bundled Vault provider initialization in the blue deployment.
FROM node:26.1.0-alpine AS runtime-dependencies
# FreeFont ships as CFF-based OTF (and ghostscript's fonts are Type 1); Chromium embeds
# those in PDFs as Type 3 glyph outlines that print poorly. DejaVu (sans-serif/monospace)
# and Liberation (Arial/Helvetica/Courier) are TrueType and embed cleanly.
RUN apk add --no-cache \
    bash \
    findutils \
    setpriv \
    postgresql-client \
    redis \
    graphicsmagick \
    imagemagick \
    ghostscript \
    curl \
    nano \
    chromium \
    nss \
    freetype \
    freetype-dev \
    harfbuzz \
    ca-certificates \
    ttf-freefont \
    font-dejavu \
    font-liberation \
    ffmpeg

# Tell Puppeteer to skip installing Chrome. We'll use the installed chromium.
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser

WORKDIR /app

# Copy package files for dependency installation
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY shared/package.json ./shared/
COPY ee/server/package.json ./ee/server/
COPY services/workflow-worker/package.json ./services/workflow-worker/

# Install only production dependencies.
# npm@11 enforces peer dependency resolution more strictly; this image only
# needs runtime deps and should not fail on dev-only peer conflicts.
RUN npm install --omit=dev --legacy-peer-deps

# CI can build the dependency layers while Next compiles on the host.
FROM runtime-dependencies

# Copy base files
COPY tsconfig.base.json ./
COPY server/setup /app/server/setup
COPY .env.example /app/.env   
COPY .env.example /app/server/.env  

# Copy the shared workspace: pre-built dist AND source. The source is required so
# the appliance tenant bootstrap (npx tsx server/scripts/create-tenant.ts) can
# resolve createTenantComplete -> shared/utils/encryption -> shared/core/getSecret
# at runtime; the webpack app uses shared/dist, but the tsx script reads the source.
COPY ./shared/ ./shared/

# Copy packages directory for webpack aliases
COPY ./packages/ ./packages/

# Appliance onboarding seeds execute in this image after Temporal creates the
# tenant. Fail the build if the runtime exports those seeds import were not
# included by the pre-build pipeline.
RUN test -f /app/packages/core/dist/index.js \
    && test -f /app/packages/db/dist/index.js

# The paginated invoice/quote preview reads this file off disk at runtime; without
# it the preview silently falls back to one unpaginated roll.
RUN test -f /app/node_modules/pagedjs/dist/paged.polyfill.min.js

# The DOCX attachment converter runs this plain-CommonJS script in a child process (it is never bundled by Next);
# without it, or without mammoth next to it, every DOCX read falls back to a link.
RUN test -f /app/packages/documents/src/lib/attachmentContent/worker/docxWorker.cjs \
    && test -f /app/node_modules/mammoth/package.json \
    && test -f /app/node_modules/turndown/package.json

# Copy pre-built Next.js artifacts (must exist locally with EE features)
# server/dist is no longer required here; workflow-worker is built/deployed separately
COPY --chown=1000:1000 ./server/.next ./server/.next

# Copy runtime files
COPY ./server/public ./server/public
COPY ./server/next.config.mjs ./server/
COPY ./server/knexfile.cjs ./server/
COPY ./server/tsconfig.json ./server/
COPY ./server/index.ts ./server/
COPY --chown=1000:1000 ./server/migrations/ ./server/migrations/
COPY --chown=1000:1000 ./server/seeds/ ./server/seeds/
COPY ./server/src/ ./server/src/
# server/scripts holds runtime entrypoints invoked at boot, notably
# create-tenant.ts which the appliance bootstrap runs to seed the initial
# tenant/admin. Without it the appliance install fails ERR_MODULE_NOT_FOUND.
COPY ./server/scripts/ ./server/scripts/

# Copy EE-specific files
COPY ./ee/server/src /app/ee/server/src
COPY --chown=1000:1000 ./ee/server/migrations/ ./server/migrations/
# Enterprise permission catalog entries, read by the merged migrations and seeds
# from ./contributions. The loader skips a missing directory silently (that is
# the Community layout), so fail the build when this image would ship without them.
COPY --chown=1000:1000 ./ee/server/permission-catalog/ ./server/migrations/utils/permissions/contributions/
RUN node -e "const { ACTIVE_PERMISSIONS, loadContributions } = require('/app/server/migrations/utils/permissions/catalog.cjs'); if (loadContributions().length === 0 || !ACTIVE_PERMISSIONS.some((p) => p.resource === 'mcp_event' && p.action === 'subscribe')) throw new Error('packaged Enterprise permission catalog is incomplete')"
COPY --chown=1000:1000 ./ee/server/seeds/ ./server/seeds/
COPY --chown=1000:1000 ./ee/server/seeds/ /app/ee/server/seeds/

# Copy core package.json for version info
COPY packages/core/package.json /app/packages/core/package.json

# Copy the entrypoint with its runtime mode already set. Keeping this as image
# metadata avoids starting a throwaway build container solely to run chmod.
COPY --chmod=0755 server/entrypoint.sh /app/entrypoint.sh
COPY scripts/runtime-permissions.sh /usr/local/bin/alga-runtime-permissions
COPY scripts/repair-secret-permissions.sh /usr/local/bin/alga-repair-secret-permissions
RUN chmod 0755 /usr/local/bin/alga-runtime-permissions /usr/local/bin/alga-repair-secret-permissions

# The image must also run as a non-root user (the browser lane runs it as
# 1000:1000; hardened deployments may too). At runtime the server creates
# logs/ in its working directory for winston's file transport and .next/cache
# for the image optimizer, and Next may rewrite tsconfig.json; a page render
# that cannot create logs/ throws. Give that user the directory, as the old
# test image did.
RUN chown 1000:1000 /app/server /app/server/tsconfig.json
RUN install -d -o 1000 -g 1000 -m 0755 /data/files && \
    install -d -o 1000 -g 1000 -m 0700 /run/secrets

EXPOSE 3000
ENV NODE_ENV=production
ENV HOME=/home/node
USER 1000:1000
ENTRYPOINT ["/app/entrypoint.sh"]
