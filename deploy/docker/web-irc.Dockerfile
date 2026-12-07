# Compose-only web client (PWA) image. Build from the repository root:
#   docker build -f deploy/docker/web-irc.Dockerfile -t chat-web .

# 1. Rust core -> WebAssembly
FROM rust:1.99-bookworm AS wasm
WORKDIR /src
COPY . .
ARG CARGO_BUILD_JOBS
ARG TARGETOS
ARG TARGETARCH
ARG TARGETVARIANT
# One CPU-sized Cargo build at a time, even when Compose builds images in parallel.
RUN --mount=type=cache,id=chat-cargo-build-slot,target=/var/lock/chat-cargo-build,sharing=locked \
    --mount=type=cache,id=chat-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=chat-cargo-git,target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=chat-cargo-target-rust1.99-bookworm-${TARGETOS}-${TARGETARCH}-${TARGETVARIANT},target=/src/target,sharing=locked \
    --mount=type=cache,id=chat-wasm-bindgen-tools-rust1.99-bookworm-${TARGETOS}-${TARGETARCH}-${TARGETVARIANT},target=/opt/chat-wasm-tools,sharing=locked \
    export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-$(nproc)}" CARGO_TARGET_DIR=/src/target \
 && export PATH="/opt/chat-wasm-tools/bin:$PATH" \
 && cargo install wasm-bindgen-cli --locked --version "$(scripts/wasm-bindgen-version.sh)" --root /opt/chat-wasm-tools \
 && scripts/build-wasm.sh release --audited-release

# 2. TypeScript/React app
FROM node:24-slim AS web
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/
ARG TARGETOS
ARG TARGETARCH
ARG TARGETVARIANT
RUN --mount=type=cache,id=chat-pnpm-v10-${TARGETOS}-${TARGETARCH}-${TARGETVARIANT},target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --package-import-method=copy
COPY web web
COPY deploy/docker/security-headers.inc.template deploy/docker/
COPY --from=wasm /src/web/src/core/pkg web/src/core/pkg
ARG VITE_EXPERIMENTAL_RESTRICTED_CHANNELS=false
ARG VITE_EXPERIMENTAL_GROUP_TOPICS=false
RUN pnpm --filter web build

# 3. Static files behind nginx with strict security headers
FROM nginxinc/nginx-unprivileged:1.31-alpine
COPY deploy/docker/nginx.conf.template /etc/nginx/templates/default.conf.template
COPY deploy/docker/security-headers.inc.template /etc/nginx/templates/security-headers.inc.template
COPY --from=web /src/web/dist /usr/share/nginx/html
COPY LICENSE /usr/share/nginx/html/LICENSE
# Extra CSP connect-src origins, e.g. the LiveKit URL: "wss://rtc.example.com"
ENV CSP_CONNECT_EXTRA=""
EXPOSE 8080
