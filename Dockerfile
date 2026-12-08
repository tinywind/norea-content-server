# syntax=docker/dockerfile:1
FROM node:26-trixie-slim AS pnpm-base
WORKDIR /app
ENV PNPM_STORE_DIR=/root/.local/share/pnpm/store
RUN --mount=type=cache,target=/root/.npm \
    npm install -g pnpm@11.25.0

FROM pnpm-base AS prod-deps
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --prod --frozen-lockfile

FROM pnpm-base AS build
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile
COPY tsconfig.web.json ./
COPY web ./web
RUN pnpm build && chmod -R u+rX /app/web /app/webdist

FROM node:26-trixie-slim
WORKDIR /app
RUN rm -f /etc/apt/apt.conf.d/docker-clean \
    && echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends
RUN mkdir -p /data/contents /data/staging && chown -R node:node /data
COPY --chown=node:node package.json ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/web ./web
COPY --from=build --chown=node:node /app/webdist ./webdist
COPY --chown=node:node src ./src
RUN chmod -R u+rX /app/src
USER node
ENV NOREA_HOST=0.0.0.0 NOREA_PORT=8787 NOREA_DATA_DIR=/data
EXPOSE 8787
CMD ["node", "src/main.ts"]
