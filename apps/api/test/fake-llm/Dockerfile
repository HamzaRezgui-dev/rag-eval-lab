# fake-llm: deterministic llama-server stand-in for the browser e2e path (CI and local
# e2e only, never deployed; docker-compose.fake-llm.yml). Build context is apps/api, so
# the fake is the same test/fake-llama.ts the api's Jest e2e suite uses.
#
# The first lines match apps/api/Dockerfile on purpose: BuildKit reuses the api's cached
# `npm ci` layer, so this image costs one tsc call on top of the api build.
FROM node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS base
WORKDIR /app
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false

FROM base AS build
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY test/fake-llama.ts test/fake-llama.ts
COPY test/fake-llm/server.ts test/fake-llm/server.ts
# Same compiler options as tsconfig.json; output is plain CommonJS using only node: modules.
RUN npx tsc --strict --target es2023 --module commonjs --moduleResolution node10 \
      --ignoreDeprecations 6.0 --types node --skipLibCheck --esModuleInterop \
      --rootDir test --outDir /out test/fake-llama.ts test/fake-llm/server.ts

FROM base AS runtime
ENV NODE_ENV=production PORT=8080
# No node_modules: the fake needs only Node's own http module.
COPY --from=build --chown=root:root /out/ ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=2s --timeout=2s --start-period=10s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "fake-llm/server.js"]
