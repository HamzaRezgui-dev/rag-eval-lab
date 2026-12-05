-- migrate:up
-- Operational table kept across releases (system-design 5.1): timings only,
-- never question text, never IPs (PRIV-1). 30-day retention is enforced by api (M4).
CREATE TABLE public.request_timing (
  id         bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  config     text NOT NULL,
  k          int NOT NULL,
  timings    jsonb NOT NULL DEFAULT '{}'::jsonb,
  status     text NOT NULL
);
CREATE INDEX request_timing_created_at_idx ON public.request_timing (created_at);

-- api_ro: INSERT and DELETE only. DELETE ... WHERE created_at < x needs SELECT on the
-- column it filters on, so exactly that column is readable.
GRANT INSERT, DELETE ON public.request_timing TO api_ro;
GRANT SELECT (created_at) ON public.request_timing TO api_ro;
GRANT USAGE ON SEQUENCE public.request_timing_id_seq TO api_ro;

-- migrate:down
DROP TABLE public.request_timing;
