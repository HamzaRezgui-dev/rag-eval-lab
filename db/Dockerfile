# db: upstream pgvector image (pinned by digest) plus the first-boot role script.
# Settings are passed as `postgres -c` flags in docker-compose.yml, not baked in.
FROM pgvector/pgvector:0.8.7-pg17-bookworm@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd
COPY --chmod=0755 init/10-roles.sh /docker-entrypoint-initdb.d/10-roles.sh
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=5 \
  CMD ["pg_isready", "-U", "postgres", "-d", "rag"]
