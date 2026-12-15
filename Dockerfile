# syntax=docker/dockerfile:1.7

FROM rust:1.100.1-slim-bookworm@sha256:e7e97f5b70b6b2ddad4aa07a235d2cf56863618ea254483aebf9e93fbac6f3bc AS csv-wasm
RUN rustup target add wasm32-unknown-unknown
WORKDIR /build/wasm-csv
COPY wasm-csv/ ./
RUN cargo test --locked && \
    cargo build --locked --target wasm32-unknown-unknown --release && \
    mkdir /csv && \
    cp target/wasm32-unknown-unknown/release/esxtop_csv.wasm /csv/ && \
    sha256sum Cargo.toml Cargo.lock rust-toolchain.toml src/*.rs > /csv/sources.sha256

FROM node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS dependencies

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COREPACK_HOME=/opt/corepack
WORKDIR /workspace

RUN set -eu; \
    mkdir -p "${COREPACK_HOME}"; \
    corepack enable; \
    corepack prepare yarn@1.22.22 --activate; \
    chmod -R a+rX "${COREPACK_HOME}"

# Keep dependency installation cacheable independently from application sources.
COPY package.json yarn.lock ./
RUN set -eu; \
    corepack yarn install --frozen-lockfile --ignore-scripts --non-interactive; \
    mkdir -p /usr/local/share/esxtop-viewer; \
    checksum="$(sha256sum package.json yarn.lock | sha256sum)"; \
    checksum="${checksum%% *}"; \
    printf '%s\n' "${checksum}" > /usr/local/share/esxtop-viewer/dependency-manifest.sha256; \
    printf '%s\n' "${checksum}" > node_modules/.docker-dependency-manifest.sha256

FROM dependencies AS dev-test

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HOME=/home/node \
    TZ=Etc/UTC

# The Playwright package is locked in yarn.lock; it selects the matching Chromium revision.
RUN set -eu; \
    corepack yarn playwright install --with-deps chromium; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /home/node/.cache/yarn; \
    chown node:node /workspace; \
    chown -R node:node /workspace/node_modules /home/node/.cache; \
    chmod -R a+rX /ms-playwright

# Keep the module outside the Compose bind mount.
COPY --from=csv-wasm /csv/ /opt/esxtop-csv/
ENV ESXTOP_CSV_WASM_PATH=/opt/esxtop-csv/esxtop_csv.wasm
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/esxtop-viewer-entrypoint
COPY --chown=node:node . .

USER node
ENTRYPOINT ["esxtop-viewer-entrypoint"]
CMD ["yarn", "dev", "--host", "0.0.0.0", "--port", "5173"]

FROM dependencies AS web-build

ARG BASE_PATH
ENV NODE_ENV=production \
    ESXTOP_CSV_WASM_PATH=/opt/esxtop-csv/esxtop_csv.wasm

COPY --from=csv-wasm /csv/ /opt/esxtop-csv/
COPY . .
RUN corepack yarn build

FROM nginx:1.30.9-alpine-slim@sha256:2192246648c6f5e77d39051cc572201eca0eb006a4bad0347eeab4768415b682 AS runtime

COPY nginx/default.conf /etc/nginx/conf.d/default.conf
RUN rm -rf /usr/share/nginx/html/*
COPY --from=web-build /workspace/dist/ /usr/share/nginx/html/
