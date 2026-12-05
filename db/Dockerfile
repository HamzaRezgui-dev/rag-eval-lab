# db: upstream pgvector image (pinned by digest) plus the first-boot role script.
# Settings are passed as `postgres -c` flags in docker-compose.yml, not baked in.
FROM pgvector/pgvector:0.8.7-pg17-bookworm@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd
# Patch OS packages fixed after the pinned digest was built. The container always runs
# as `postgres`, so the entrypoint never needs gosu (whose Go runtime carries CVEs).
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -f /usr/local/bin/gosu
COPY --chmod=0755 init/10-roles.sh /docker-entrypoint-initdb.d/10-roles.sh
USER postgres
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
  CMD ["pg_isready", "-U", "postgres", "-d", "rag"]
