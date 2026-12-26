FROM oven/bun:1.4.3 AS web
WORKDIR /build
COPY package.json bun.lock tsconfig.json ./
COPY plugin/package.json ./plugin/package.json
COPY web/package.json ./web/package.json
RUN bun install --frozen-lockfile
COPY plugin/src/outline.ts plugin/src/projection.ts plugin/src/timeline.ts plugin/src/transcript-stream.ts ./plugin/src/
COPY scripts/timeline-worker.ts ./scripts/
COPY web ./web
RUN bun run web:build
RUN bun build --compile ./scripts/timeline-worker.ts --outfile /build/spool-timeline

FROM rust:1-bookworm AS build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY server ./server
RUN cargo build --locked --release --package spool-server

FROM debian:bookworm-slim AS runtime
RUN apt-get update && apt-get install --no-install-recommends -y ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /build/target/release/spool-server /usr/local/bin/spool-server
COPY --from=web /build/web/dist /opt/spool/web
COPY --from=web /build/spool-timeline /usr/local/bin/spool-timeline
USER 10001:10001
ENV BIND_ADDR=0.0.0.0 PORT=8080 ASSETS_DIR=/opt/spool/web SPOOL_TIMELINE_WORKER=/usr/local/bin/spool-timeline
EXPOSE 8080
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/spool-server"]
