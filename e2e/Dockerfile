# e2e runner: Playwright with its pinned browsers. Test-only, never deployed.
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199
WORKDIR /e2e
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY playwright.config.ts tsconfig.json ./
COPY tests ./tests
RUN chown -R pwuser:pwuser /e2e
USER pwuser
CMD ["npx", "playwright", "test"]
