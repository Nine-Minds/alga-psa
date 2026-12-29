ARG SERVER_IMAGE_REPO=ghcr.io/nine-minds/alga-psa-ce
ARG ALGA_IMAGE_TAG=latest

FROM ${SERVER_IMAGE_REPO}:${ALGA_IMAGE_TAG}

USER root

RUN apk add --no-cache \
    postgresql-client \
    sqlite \
    curl

WORKDIR /opt/setup

COPY setup/entrypoint.sh ./entrypoint.sh
COPY setup/config.ini ./config.ini
COPY server/setup/create_database.js /app/server/setup/create_database.js
# The base server image may contain old migrations/seeds; remove them so we don't accidentally run stale artifacts.
RUN rm -rf /app/server/migrations /app/server/seeds /app/ee/server/migrations && \
    mkdir -p /app/scripts \
      /app/server/migrations \
      /app/server/seeds \
      /app/ee/server/migrations

COPY scripts/ /app/scripts/
COPY server/migrations/ /app/server/migrations/
COPY server/seeds/ /app/server/seeds/
COPY ee/server/migrations/ /app/ee/server/migrations/
# Staged where the catalog loader does not look, so Community runs of this image
# keep the Community catalog; entrypoint.sh adds it to the Enterprise migrations.
COPY ee/server/permission-catalog/ /app/ee/setup/permission-catalog/
RUN chmod +x ./entrypoint.sh

USER node

ENTRYPOINT ["/opt/setup/entrypoint.sh"]
