# e2e runner: Playwright with its pinned browsers. Test-only, never deployed.
FROM mcr.microsoft.com/playwright:v1.66.0-noble@sha256:34fd38488e4367bb217f88795119f8f07eb2822ee8684d7f24d3430945319bbe
WORKDIR /e2e
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY playwright.config.ts tsconfig.json ./
COPY tests ./tests
RUN chown -R pwuser:pwuser /e2e
USER pwuser
CMD ["npx", "playwright", "test"]
