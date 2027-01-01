# Community Edition image (email-service-ce). It contains no ee/ code.
# The Enterprise image is built from ee/email-service/Dockerfile; keep the shared
# steps identical (scripts/tests/email-service-images.test.mjs checks this).
FROM node:22-alpine AS builder

# The edition is chosen by the Dockerfile. Fail rather than ignore the old
# argument: an ignored one would ship this CE image to an Enterprise deployment.
ARG INCLUDE_EE
RUN if [ -n "$INCLUDE_EE" ]; then \
      echo "ERROR: INCLUDE_EE is not supported. Build the Enterprise image with ee/email-service/Dockerfile." >&2; \
      exit 1; \
    fi

RUN apk add --no-cache \
    postgresql-client \
    curl \
    bash

WORKDIR /app

RUN npm install -g typescript @types/node tsc-alias

COPY tsconfig.base.json ./
COPY tsconfig.json ./
COPY types/ ./types/
COPY package.json package-lock.json ./

COPY shared/package.json ./shared/
COPY services/email-service/package.json ./services/email-service/
COPY server/package.json ./server/
COPY packages/conversations/package.json ./packages/conversations/
COPY packages/core/package.json ./packages/core/
COPY packages/db/package.json ./packages/db/
COPY packages/auth/package.json ./packages/auth/
COPY packages/authorization/package.json ./packages/authorization/
COPY packages/email/package.json ./packages/email/
COPY packages/licensing/package.json ./packages/licensing/
COPY packages/tags/package.json ./packages/tags/
COPY packages/tenancy/package.json ./packages/tenancy/
COPY packages/ui/package.json ./packages/ui/
COPY packages/user-composition/package.json ./packages/user-composition/
COPY packages/validation/package.json ./packages/validation/
COPY packages/workflow-streams/package.json ./packages/workflow-streams/
COPY packages/ee/package.json ./packages/ee/
COPY packages/event-bus/package.json ./packages/event-bus/
COPY packages/event-schemas/package.json ./packages/event-schemas/
COPY packages/formatting/package.json ./packages/formatting/
COPY packages/predicates/package.json ./packages/predicates/
COPY packages/storage/package.json ./packages/storage/
COPY packages/types/package.json ./packages/types/

RUN --mount=type=cache,target=/root/.npm npm config set legacy-peer-deps true && PUPPETEER_SKIP_DOWNLOAD=true npm ci --include-workspace-root \
  --workspace=@alga-psa/shared \
  --workspace=email-service \
  --workspace=server \
  --workspace=@alga-psa/core \
  --workspace=@alga-psa/db \
  --workspace=@alga-psa/ee-stubs \
  --workspace=@alga-psa/email \
  --workspace=@alga-psa/event-bus \
  --workspace=@alga-psa/event-schemas \
  --workspace=@alga-psa/formatting \
  --workspace=@alga-psa/predicates \
  --workspace=@alga-psa/storage \
  --workspace=@alga-psa/types

COPY shared/ ./shared/
COPY server/ ./server/
COPY packages/ ./packages/

# Predicates must build first: types and shared import it via dist/.
WORKDIR /app/packages/predicates
RUN npm run build

WORKDIR /app/packages/types
RUN npm run build

WORKDIR /app/packages/core
RUN npm run build && tsc-alias -p tsconfig.json -f --resolve-full-paths

WORKDIR /app/packages/db
RUN npm run build && tsc-alias -p tsconfig.json -f --resolve-full-paths

WORKDIR /app/packages/event-schemas
RUN npm run build

WORKDIR /app/packages/event-bus
RUN npm run build

WORKDIR /app/packages/formatting
RUN npm run build

WORKDIR /app/shared
RUN npm run build

WORKDIR /app/packages/storage
RUN npm run build

# Compile the installed workspace export from source. The EE mailbox code
# resolves it through the package's exports in the built worker.
WORKDIR /app/packages/email
RUN npm run build

WORKDIR /app/services/email-service
COPY services/email-service/ ./
RUN npm run build

# A CE image that carries EE code must never leave the builder.
RUN if [ -e /app/ee ] || [ -e dist/ee ]; then \
      echo "ERROR: the CE email-service image contains ee/ code." >&2; exit 1; \
    fi

COPY services/email-service/entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

# Trim build-time-only bulk in the builder so the runtime COPY captures the
# already-trimmed tree (deleting after the COPY would not reclaim space).
# server/ is type-imports-only at build; the email service never loads it.
RUN rm -rf /app/server /app/node_modules/server \
    && npm cache clean --force 2>/dev/null || true

# ---------------------------------------------------------------------------
# Runtime stage: clean image with only the runtime tree (drops intermediate
# build layers + server/ source).
# ---------------------------------------------------------------------------
FROM node:22-alpine AS runtime

RUN apk add --no-cache \
    postgresql-client \
    curl \
    bash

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
