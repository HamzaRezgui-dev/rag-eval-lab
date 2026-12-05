# e2e runner: Playwright with its pinned browsers. Test-only, never deployed.
FROM mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5
WORKDIR /e2e
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY playwright.config.ts tsconfig.json ./
COPY tests ./tests
RUN chown -R pwuser:pwuser /e2e
USER pwuser
CMD ["npx", "playwright", "test"]
