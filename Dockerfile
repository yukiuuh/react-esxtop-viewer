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

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS dependencies

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COREPACK_HOME=/opt/corepack
WORKDIR /workspace

# Node 26 no longer bundles Corepack.
ADD --checksum=sha256:6d6d915f2ff791d251248003ba839842735be525adec278f7058755c51f5ef60 \
    https://registry.npmjs.org/corepack/-/corepack-0.37.0.tgz /tmp/corepack.tgz
RUN set -eu; \
    npm install --global --offline --ignore-scripts --no-audit --no-fund /tmp/corepack.tgz; \
    corepack install --global yarn@1.22.22; \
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

FROM nginx:1.31.0-alpine-slim@sha256:241b0d0fe06250e026e7a35a008d022c9a1d3bec19442d65cc33b84d0b5dd64d AS runtime

COPY nginx/default.conf /etc/nginx/conf.d/default.conf
RUN rm -rf /usr/share/nginx/html/*
COPY --from=web-build /workspace/dist/ /usr/share/nginx/html/
