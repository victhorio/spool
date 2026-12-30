FROM oven/bun:1.5.0 AS web
WORKDIR /build
COPY package.json bun.lock bunfig.toml tsconfig.json ./
COPY plugin/package.json ./plugin/package.json
COPY web/package.json ./web/package.json
RUN bun install --frozen-lockfile
COPY plugin/src/transcript-stream.ts ./plugin/src/
COPY transcript ./transcript
COPY scripts/spool-worker.ts scripts/timeline-worker.ts scripts/artifact-worker.ts scripts/artifact-references.ts scripts/artifact-html-tree.ts ./scripts/
COPY web ./web
RUN bun run web:build \
    && mkdir /build/workers \
    && bun build --compile --aot ./scripts/spool-worker.ts --outfile=/build/workers/spool-worker \
    && for worker in timeline-worker artifact-worker; do \
         printf '#!/bin/sh\nexec /opt/spool/workers/spool-worker %s\n' "$worker" >"/build/workers/$worker"; \
         chmod 755 "/build/workers/$worker"; \
       done

FROM debian:bookworm-slim AS build
ARG TARGETARCH
ARG BLOOD_VERSION=0.0.22
RUN apt-get update \
    && apt-get install --no-install-recommends -y ca-certificates curl git clang-16 libpq-dev libssl-dev libcurl4-openssl-dev \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in arm64) arch=arm64;; amd64) arch=x86_64;; *) exit 1;; esac; \
    origin="https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}"; \
    archive="blood-${BLOOD_VERSION}-linux-${arch}.tar.gz"; \
    mkdir /opt/blood; cd /opt/blood; \
    curl -fsSL "$origin/$archive" -o "$archive"; \
    curl -fsSL "$origin/SHA256SUMS.txt" -o SHA256SUMS.txt; \
    grep "  $archive\$" SHA256SUMS.txt | sha256sum -c; \
    tar -xzf "$archive"; rm "$archive" SHA256SUMS.txt; \
    test -x blood; test -s std-store/sysroot.k2
WORKDIR /build
COPY server-blood/package.blood server-blood/package.lock ./
RUN /opt/blood/blood pkg fetch
COPY server-blood/ ./
RUN BLOOD_CC=clang-16 BLOOD_CPU=generic /opt/blood/blood build -o /spool-archive

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install --no-install-recommends -y ca-certificates libpq5 libssl3 libcurl4 nginx-light gettext-base \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /spool-archive /usr/local/bin/spool-archive
COPY --from=web /build/web/dist /opt/spool/web
COPY --from=web /build/workers /opt/spool/workers
COPY server-blood/migrations /opt/spool/migrations
COPY server-blood/ingress.conf server-blood/nginx.conf /opt/spool/
COPY --chmod=755 server-blood/entrypoint /opt/spool/entrypoint
WORKDIR /opt/spool
RUN ln -s spool-archive /usr/local/bin/spool-server
USER 10001:10001
ENV PORT=8080 SPOOL_INTERNAL_PORT=8081 ASSETS_DIR=/opt/spool/web SPOOL_MIGRATIONS_DIR=/opt/spool/migrations \
    SPOOL_TIMELINE_WORKER=/opt/spool/workers/timeline-worker SPOOL_ARTIFACT_WORKER=/opt/spool/workers/artifact-worker
EXPOSE 8080
ENTRYPOINT ["/opt/spool/entrypoint"]
