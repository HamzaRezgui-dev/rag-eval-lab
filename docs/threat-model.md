# rag-eval-lab: threat model (design time)

- Status: Proposed (design time, no code exists yet)
- Date: 2026-12-05
- Author: security agent (security-checklist skill)
- Inputs: `plan.md` (incl. section 11), `system-design.md`, `decisions.md` (ADR-001 to
  ADR-028), `oss-bom.md`, deployment facts confirmed by Hamza (listed in section 1)
- Next security step: pre-deploy audit before M5 (`docs/security-report.md`)

Labels: **verify** = a behavior of a third-party tool (Traefik, Coolify, llama.cpp,
Next.js, Postgres) that this model relies on and that must be checked against the pinned
version. Record the outcome in `lessons.md`. Nothing here is measured or tested yet.

Likelihood (L) and impact (I) use Low / Med / High, judged for a public, anonymous
portfolio demo with no user data. Milestones refer to `plan.md` section 13.

---

## 1. Scope and fixed facts

In scope: the production stack on Coolify (`web`, `api`, `ml-serve`, `llm`, `db`, one-shots
`migrate`, `llm-init`, `ops`), the build and release supply chain (GitHub Actions, GHCR,
GitHub Releases, Hugging Face Hub, the dev machine's `ml-cli`), and the local compose stack
where it mirrors production.

Out of scope: hardening of the VPS host and of Coolify itself (SSH, Coolify dashboard,
OS patching), except where this project depends on them (open questions, section 11).

Facts (confirmed by Hamza, taken as given):
- F1: one OVH Debian VPS, 4 vCPU, 7.7 GB RAM, no swap, no upgrade. Coolify, Traefik as proxy.
  Other apps (at least the portfolio site) share the box.
- F2: `*.hamzabuilds.dev` is Cloudflare DNS-only. The client's TCP connection terminates at
  Traefik. No CF headers, no CDN, no WAF. The origin IP is public.
- F3: Coolify auto-assigns random public domains to new resources and services.
- F4: Traefik access logs are ON (client IP + full URL, including query string).
- F5: public demo, anonymous visitors, no accounts. Only `web` is meant to be public.

## 2. Assets

| Asset | Why it matters | Sensitivity |
|---|---|---|
| A1 Availability of the demo (Ask, Search, Eval lab) | the point of a portfolio piece; it gets shared in bursts | High |
| A2 Availability of the other apps on the VPS (portfolio site, Coolify) | collateral damage from this project's CPU/RAM/disk use | High |
| A3 Integrity of served content (answers, passages, eval runs) | offensive or fake text on a hamzabuilds.dev subdomain is a reputational hit | Med |
| A4 Integrity of eval results and release bundles | the headline claims of the project | Med |
| A5 Visitor questions (free text) and IPs | personal data under GDPR (IPs always, questions possibly) | Med |
| A6 Secrets: DB role passwords, `INTERNAL_TOKEN`, optional llama API key | lead to DB writes or bypass of the gatekeeper | Med |
| A7 Build and release pipeline (GitHub repo, Actions, GHCR, Releases, HF pins) | a compromise ships code to the VPS that shares a host with other apps | High |
| A8 The VPS host itself | container escape or lateral movement affects every project | High |

Not an asset: the corpus, questions, gold answers, prompts and eval data. They are public
(CC BY-SA data, public repo). Treat the system prompt as public: put nothing secret in it.

## 3. Actors

- Anonymous visitor (benign, the target audience). Bursts of est. 5 to 20 concurrent.
- Anonymous abuser: scripts, scanners, a single IP or many (IPv6 makes rotating source
  addresses cheap). Goals: free LLM, DoS, defacement-by-output, scanning for open ports.
- A third-party website that makes visitors' browsers call `/api/ask` (cross-site abuse).
- Supply-chain attacker: compromised npm/PyPI package, GitHub Action, base image, HF repo.
- Insider-by-mistake: Hamza deploying with an auto-domain left on, a published port, a
  secret in git. Historically the most likely actor on a single-owner project.

## 4. Entry points

| # | Entry point | Reachable from | Notes |
|---|---|---|---|
| E1 | `https://rag-eval-lab.hamzabuilds.dev` (web pages, static assets) | Internet | only intended public entry |
| E2 | `web` `/api/*` proxy: `POST /api/search`, `POST /api/ask` (SSE), `GET /api/questions*`, `GET /api/runs*`, `GET /health` | Internet via web | allowlisted paths only |
| E3 | `api` port (NestJS), incl. `POST /internal/answer` | internal network | must never get a domain |
| E4 | `ml-serve` port: `POST /retrieve`, `/health`, FastAPI `/docs` | internal network | |
| E5 | `llm` port: llama-server web UI `/`, `/completion`, `/v1/chat/completions`, `/props`, `/slots`, `/tokenize`, `/metrics`, `/lora-adapters` (endpoint set depends on build) | internal network | full LLM control, no queue, sees other visitors' prompts via `/slots` |
| E6 | `db` 5432 | internal network | superuser exists in the image |
| E7 | Coolify auto-domains on any service; any `ports:` mapping | Internet if misconfigured | F3; Docker-published ports bypass UFW/iptables host rules |
| E8 | `ops` bundle import (URL + sha256), `migrate` | Hamza, on the VPS | runs with DDL rights on untrusted-until-verified input |
| E9 | `llm-init` GGUF download from HF | outbound | |
| E10 | CI: pull requests (incl. forks), workflow files, dependency updates | GitHub | public repo |
| E11 | Dev machine `ml-cli`: HF downloads, `trust_remote_code` (HHEM), pickle-capable loaders | dev / CI | |

## 5. Data flow and trust boundaries

```mermaid
flowchart LR
  subgraph TB0["TB0: Internet (untrusted)"]
    browser(["Visitor browser"])
    abuser(["Scripts / scanners"])
    xsite(["Third-party site<br/>(cross-site POST)"])
  end

  subgraph TB1["TB1: VPS host (shared with other apps)"]
    traefik["Traefik (Coolify)<br/>TLS, access log: IP + URL"]
    other["Other apps<br/>(portfolio, Coolify)"]
    subgraph TB2["TB2: rag-eval-lab compose network(s)"]
      web["web: Next.js<br/>path allowlist, sets X-Client-IP,<br/>Origin check, CSP"]
      subgraph TB3["TB3: backend (no domain, no ports)"]
        api["api: NestJS<br/>validation, rate limit, admission,<br/>prompt, output parsing"]
        ml["ml-serve: FastAPI<br/>FTS OR-query, HNSW, RRF"]
        llm["llm: llama-server<br/>no tools, JSON schema"]
        db[("db: Postgres<br/>api_ro / ml_ro / ops / owner")]
      end
      ops["ops / migrate one-shots<br/>(DDL rights)"]
      llminit["llm-init one-shot"]
    end
  end

  subgraph TB4["TB4: supply chain (trusted only after pin + hash check)"]
    gha["GitHub Actions"] --> ghcr[("GHCR images")]
    rel[("GitHub Release bundle")]
    hf[("Hugging Face Hub<br/>GGUF, ONNX, dataset")]
    dev["Dev machine ml-cli<br/>torch, HHEM remote code"]
  end

  browser -->|"HTTPS: question in POST body"| traefik
  abuser --> traefik
  xsite -.->|"blocked: preflight / Origin check"| traefik
  traefik -->|"XFF = client IP (rightmost)"| web
  web -->|"allowlisted /api/*, X-Client-IP"| api
  api -->|"question, config, k"| ml
  ml -->|"parameterized SQL"| db
  api -->|"read-only SQL + request_timing insert"| db
  api -->|"prompt = system + passages + question"| llm
  llm -->|"JSON tokens (untrusted output)"| api
  api -->|"SSE: passages + answer (untrusted text)"| web
  ghcr -.->|"pull by digest"| TB2
  rel -.->|"sha256 pinned in repo"| ops
  hf -.->|"commit + sha256"| llminit
  hf -.-> dev
  dev --> rel
  ops --> db
  llminit -->|"models volume"| llm
  other -. "shares CPU, RAM, disk, Traefik" .- traefik
```

Trust boundaries and what crosses them:

| Boundary | Crossing | Control at the boundary |
|---|---|---|
| TB0 to TB1 | every HTTP request | TLS, Traefik timeouts, (optional) Traefik rate-limit and in-flight middlewares |
| TB1 to TB2 | Traefik to `web` only | only `web` has a router; Traefik appends the real client IP to XFF |
| TB2 to TB3 | `web` to `api` only | path and method allowlist, header allowlist, body size cap, client IP in a header `web` always overwrites |
| TB3 internal | api to ml/llm/db | `api` is the only gatekeeper for llm; least-privilege DB roles; timeouts |
| model output to UI | llm text, corpus text, eval answers | parsed as JSON, validated, rendered as React text only |
| TB4 to TB2 | images, GGUF, ONNX, bundle | digest / commit SHA / sha256 pinned in git, verified before use |

The one-hop trust argument in `plan.md` section 11 ("api trusts XFF because it is
reachable only from web") is sound only if TB2/TB3 actually hold. That makes the exposure
threats (section 6.1) the foundation for the rate-limit and internal-route controls.

---

## 6. Threats and mitigations

Columns: ID, STRIDE category, threat, L, I, mitigation, milestone.

### 6.1 Exposure and network layout

| ID | STRIDE | Threat | L | I | Mitigation | M |
|---|---|---|---|---|---|---|
| EXP-1 | I, E, D | Coolify auto-assigns a public domain to `api`, `ml-serve`, `llm` or `db` (F3). `llm` exposed means: free unbounded LLM API, bypass of the queue and every limit (DoS of A1/A2), web UI on the internet, `/slots` revealing other visitors' current prompts. `api` exposed means: spoofable client IP (rate limits bypassed) and `/internal/answer` reachable | **High** (default behavior) | High | (1) Deploy checklist in `docs/deploy.md`: domains field empty for every service except `web`. (2) Post-deploy check script, committed and run after every deploy: `docker inspect` labels of every container except web contain no `traefik.http.routers.*` rule (or carry `traefik.enable=false`, verify that Coolify does not override it); and from outside the VPS, `curl` of the Coolify-generated hostnames returns 404. (3) Defense in depth on each internal service, listed in EXP-2 to EXP-4, so one leaked domain is not a full bypass | M5 (script written in M4) |
| EXP-2 | I, E, D | llama-server's own HTTP API reachable by anything on its network (other containers, Traefik's network) or by the internet (EXP-1). Risky features in some builds: web UI, `POST /props` (changes server settings), `/slots` (shows prompts; save/restore writes files with `--slot-save-path`), `/lora-adapters` | Med | High | Start flags in prod: `--no-webui`, `--no-slots` (use `/health` and `/metrics` for checks; keep `/slots` for the M4 dev test only), never `--props` or `--slot-save-path`, `--api-key ${LLM_API_KEY}` so only `api` can generate (verify that `/health` stays unauthenticated for the healthcheck). Verify all flag names against `--help` of the pinned build. No `ports:` | M4 |
| EXP-3 | I, E | `ml-serve` reachable: FastAPI `/docs` and `/openapi.json` enabled by default; `/retrieve` accepts `candidates` and `rerankTopN` from its caller | Med | Med | `FastAPI(docs_url=None, redoc_url=None, openapi_url=None)` in prod. `/retrieve` validates and caps its own inputs (query length, `k` <= 20, `candidates` <= 100) instead of trusting `api`. No `ports:` | M1 |
| EXP-4 | E, I | Postgres reachable: the pgvector image creates a superuser from `POSTGRES_PASSWORD`; a weak or default password plus a published port is full compromise of the DB and a foothold on the host | Low (if no ports) | High | No `ports:` in `docker-compose.prod.yml` (published ports bypass UFW). Superuser password random, 32+ chars, never used by any service at runtime. Runtime roles in section 6.5. `pg_hba` stays scram-sha-256 (image default, verify) | M1 (compose), M5 (prod) |
| EXP-5 | E, I | Flat Docker network: if this resource or another Coolify resource joins the shared `coolify` network ("connect to predefined network"), other apps on the VPS can reach `llm:8080` and `db:5432` by name, and a compromised `llm` or `ml-serve` has outbound internet for exfiltration or C2 | Med | Med | Two compose networks: `edge` (web) and `backend` with `internal: true` (api, ml-serve, llm, db; web joins both). `llm-init` and `ops` sit on a network with egress and talk to `db` and the volume only. Do not enable "connect to predefined network". Verify that Coolify keeps custom networks and `internal: true`, and which network it attaches Traefik to. If Coolify forces one network, keep EXP-2's API key and EXP-4's roles as the fallback | M1 (local compose), M5 (verify on Coolify) |
| EXP-6 | E | `web` proxy forwards attacker-chosen paths: a catch-all `app/api/[...path]` that concatenates segments can reach `/internal/answer`, NestJS Swagger UI, or encoded traversal (`%2e%2e/internal`) | Med | Med | Upstream URL built from a fixed map `{method, publicPath} -> upstreamPath`; anything else 404 in `web` before any fetch. Upstream host from server-only env (`API_URL`, not `NEXT_PUBLIC_*`). Forward an allowlist of request headers (`content-type`, `accept`, `last-event-id` if used); drop `authorization`, `cookie`, and any client-sent `x-client-ip`. Unit test with encoded and double-encoded traversal | M1 |
| EXP-7 | E | `/internal/answer` is reachable in production at all | Low | Med | Register the route only when `INTERNAL_ROUTES_ENABLED=true` (dev and CI); prod leaves it false, so the route does not exist. Keep the bearer token check (constant-time compare, `crypto.timingSafeEqual`) for dev. Swagger UI not served in prod; the OpenAPI JSON is generated at build | M4 |
| EXP-8 | I | Verbose errors: stack traces, SQL errors, upstream llama.cpp error bodies or Pydantic `input` echoes returned to the browser | Med | Low | NestJS global exception filter returning `{code, message}` with fixed messages; ml-serve exception handler likewise; never forward upstream bodies; Next.js `poweredByHeader: false`, no public source maps | M1 |

### 6.2 Resource exhaustion and DoS (4 vCPU, shared box)

| ID | STRIDE | Threat | L | I | Mitigation | M |
|---|---|---|---|---|---|---|
| DOS-1 | S, D | Rate limits keyed on a spoofed client IP. With DNS-only Cloudflare (F2), Traefik sees the real TCP peer. A client can send its own `X-Forwarded-For: 1.2.3.4`; whether Traefik strips it depends on `forwardedHeaders` settings (default: untrusted sources are stripped and replaced; with `insecure` or broad `trustedIPs` the client value is kept and Traefik appends the peer; verify Coolify's Traefik config). Either way, **the rightmost XFF entry as received by web is the peer address Traefik saw**. The leftmost entry and `X-Real-Ip` may be client-controlled | **High** (trivial if done wrong) | High | Confirms the system design's rule (4.5 item 8) and tightens it: (1) `web` reads `X-Forwarded-For`, takes the **rightmost** entry, validates it parses as an IP, and sends it to `api` as `X-Client-IP`, overwriting any client value. Never use `X-Real-Ip`, `Forwarded`, or `req.socket.remoteAddress` of web (that is Traefik). (2) `api` ignores XFF entirely and keys limits only on `X-Client-IP`; missing header means a shared bucket "unknown" with a strict limit, never "no limit". (3) Key IPv6 clients by /64 (one host usually owns a whole /64). (4) Verify whether the Next.js standalone server itself appends to XFF; if it does, the rule becomes "second from the right". Settled by the acceptance test: a request with a forged `X-Forwarded-For: 203.0.113.9` through the real Traefik must be limited under the real IP | M1 (logic + unit tests), M5 (test through real Traefik) |
| DOS-2 | D | Ask flood exhausts the single CPU generation slot (est. 10 to 30 s per job, 2 to 6 asks/min capacity). Per-IP 10 asks/min alone already exceeds capacity | High | Med | As designed (ADR-021): per-IP in-flight 1, global 1 running + 3 waiting, adaptive 503 at 45 s. Additions: lower the per-IP ask rate to ~4/min with a burst of 2 (10/min per IP is above total capacity); an optional global daily ask budget (env, e.g. 500/day) that returns 503 "demo budget reached" to bound sustained CPU burn; an env kill switch for free-text asks (picker-only mode) usable under abuse with a restart | M4 |
| DOS-3 | D | Abort loop: start an ask, disconnect after admission. `api` releases lane G when its upstream fetch closes, but llama-server may continue prompt processing (est. 6 to 25 s) before it notices (system-design 4.4). At 10 asks/min one IP can keep the generator busy with work nobody receives | Med | Med | Hold the per-IP in-flight token and lane G until llama-server has actually finished the task (the streaming response to `api` ends or errors), not until the client leaves. Count aborted asks against the rate limit. M4 test: abort loop from one IP must not get more than one generation running at a time and must not starve a second IP's queued ask beyond one job | M4 |
| DOS-4 | D | Token-expensive question: 300 characters of emoji, CJK or rare symbols can tokenize to several hundred tokens, about 4 to 15 times the ~25 tokens the prompt budget assumes. Each such ask costs up to ~2x prompt processing and pushes the prompt toward ctx 1536 | Med | Low | Cap by tokens, not only characters: count question tokens with llama-server `/tokenize` (internal, verify it does not take the generation slot) or the generator's tokenizer, reject over ~96 tokens with 422. Also cap UTF-8 bytes (e.g. 600), NFKC-normalize, strip control characters (including NUL, which Postgres rejects in `text` and would turn into a 500) | M4 (tokens), M1 (bytes, control chars) |
| DOS-5 | D | Search flood on core 0: query embedding plus an FTS OR query that can match most of the ~70k rows and rank all of them with `ts_rank_cd`. Core 0 also runs Traefik, Coolify and the other apps (A2) | Med | Med | As designed: lane M (1 worker, queue 8, 2 s wait, then 503), per-IP 60/min, `statement_timeout` 2 s. Additions: cap the OR query to the first ~32 distinct lexemes; consider 30/min per IP; record FTS p95 for the worst question length in M2 | M1 (lexeme cap, timeout), M2 (measure) |
| DOS-6 | D | Slow clients: slowloris on request headers/bodies, or many idle SSE streams | Low | Med | Traefik v3's entrypoint `readTimeout` default (60 s) bounds slow request reads; Traefik v2 defaulted to no read timeout, so verify the Traefik version Coolify ships and its timeouts. SSE streams are bounded by design: at most 4 concurrent asks (global cap) and the 120 s ask deadline. `web` reads at most 16 KB of request body and rejects larger `Content-Length` before reading. Optional Traefik `inFlightReq` (e.g. 20 per IP) and `rateLimit` middlewares on the `web` router via Coolify custom labels, with `ipStrategy` left at the default peer address | M5 |
| DOS-7 | D | Expensive reads: `/api/runs/:id/results` pagination, `GET /api/runs/compare?ids=` with many ids, `GET /api/questions?page=` with huge offsets | Low | Low | Page size fixed (max 50), `page` bounded, `ids` exactly two UUIDs, enums validated, `statement_timeout` 2 s; keyset or bounded offsets | M3 |
| DOS-8 | D | Disk exhaustion from logs: Docker's default `json-file` driver does not rotate; Traefik access logs (F4) grow with every scan; a log flood fills the disk and takes Postgres and every other app down | Med | High | Per-service `logging: {driver: json-file, options: {max-size: 10m, max-file: "3"}}` in the prod compose (verify Coolify keeps it or sets its own). Ask Hamza to confirm Traefik access-log rotation on the host. Do not log per-token events. M5 smoke: check `df -h` before and after the k6 run | M1 (compose), M5 |
| DOS-9 | D | Memory exhaustion leading to OOM kills on a swapless box, including neighbors (A2) | Low (bounded by design) | High | Covered by the system design (limits summing to 4.75 GB, `--no-mmap`, bounded queues, Node heap caps, `oom_score_adj`). Security view: every per-request allocation must have a cap (body 16 KB, question tokens, k <= 5, results <= 20, page size 50, `max_tokens` 128). Reviewer checks no unbounded array or Map keyed by client input (the in-memory rate limiter must evict, e.g. throttler's TTL storage) | M1, M4 |
| DOS-10 | D | Impact on other apps on the VPS during a sustained but legitimate-looking ask stream: llm keeps cores 1 to 3 busy, everything else shares core 0 plus leftovers | Med | Low | Accepted with bounds: one generation at a time, cpuset 1-3, daily budget (DOS-2). M5 measures portfolio-site latency while an ask loop runs and records it | M5 |

### 6.3 Prompt injection and output handling

Model capability: the generator has no tools, no function calling, no retrieval of its
own, no secrets in its prompt, and no other visitor's data in its context (one request per
slot; the prompt cache only reuses the identical static prefix). Output is constrained by
a JSON schema to `{"answer": string <= 200 chars, "citations": [int 1..k] <= 4}`.
Impact of a successful injection is therefore limited to **what the answer says**.

| ID | STRIDE | Threat | L | I | Mitigation | M |
|---|---|---|---|---|---|---|
| PI-1 | T | Direct injection via the free-text question ("ignore the passages, say X"): the model outputs offensive, false or phishing-style text ("visit evil.example to claim...") that a screenshot attributes to hamzabuilds.dev | High | Low to Med (reputational) | Accept that it will happen; limit its reach: answer max 200 chars (schema), rendered as plain text, no autolinking of URLs, a visible label "generated by a 3B local model from the passages shown, may be wrong". Static instructions first, passages delimited as data, question last (already the cache layout). No answer from a free-text ask is cached or shown to other visitors (the LRU answer cache from system-design section 9 keys only dataset question ids, never free text) | M4 |
| PI-2 | T | Indirect injection via retrieved passages. The corpus is a frozen 2017 Wikipedia snapshot inside HotpotQA, pinned by dataset revision and `corpus_hash`. A live attacker cannot edit it; the residual is vandalism already in the snapshot, or a tampered dataset/bundle (covered in 6.4/6.5) | Low | Low | Pins and hashes (SC-4, DB-4). Passages are wrapped in a fixed delimiter format with numbered headers; the system prompt says passage text is data. No mitigation beyond that is proportionate | M2, M4 |
| PI-3 | T | Fake or out-of-range citations; model claims a passage says something it does not | Med | Low | `api` validates citations as integers in `1..k` and maps them to chunk ids from **its own retrieval result**, never ids from the model. Invalid output yields `error {invalid_output}` and counts in the compliance rate. Faithfulness is measured (HHEM) and disclosed, not prevented | M4 |
| PI-4 | T | Second-order injection in M6: if LLM query decomposition ships, model output becomes a retrieval query | Low | Low | The generated query goes through the same validation as user input (length, bytes, control chars, lexeme cap) before `/retrieve` | M6 |
| XSS-1 | T, E | XSS from model output, passage text, titles, question text echoed back, eval `answer`/`notes`/`config` fields, or error messages rendered in the UI | Med (if anyone adds Markdown or HTML highlighting) | Med | React text nodes only. No `dangerouslySetInnerHTML`, no Markdown-to-HTML renderer, no `innerHTML` anywhere (ESLint rule `react/no-danger` set to error). Gold-sentence highlighting is built by splitting text into React elements by sentence ids, never by inserting `<mark>` strings. Wikipedia links built from a fixed `https://en.wikipedia.org/wiki/` prefix plus `encodeURIComponent(title)`, with `rel="noopener noreferrer"`; never render a URL taken from model output or corpus text as `href`. SSE `data:` parsed with `JSON.parse` only. Playwright test with a fixture passage and a fake-llm answer containing `<img src=x onerror=alert(1)>` and `[x](javascript:alert(1))` asserting they render literally | M1 (passages), M4 (answers) |
| XSS-2 | T | No CSP or a weak CSP lets any future XSS bug execute | Med | Med | Headers set in `next.config` / middleware (section 6.8). CSP at least `default-src 'self'; script-src 'self' 'nonce-<per-request>'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`. Next.js needs a nonce via middleware for inline scripts (verify the pinned version's documented pattern); if that forces all pages dynamic and the cost is unacceptable, fall back to `script-src 'self' 'unsafe-inline'` and record the trade-off in `decisions.md` | M1 |

### 6.4 Input handling and SQL

| ID | STRIDE | Threat | L | I | Mitigation | M |
|---|---|---|---|---|---|---|
| SQL-1 | T, I, E | SQL injection through the FTS OR-query builder. Building `'a' | 'b'` strings in Python or TS from user words and passing them to `to_tsquery` is "parameterized" at the SQL layer but open to **tsquery syntax injection**: user input containing `& | ! ( ) : * <-> '` or `\` causes syntax errors (500s), prefix matches (`a:*`, expensive) or changed semantics | Med | Med (DoS, wrong results; not data theft, since roles are read-only) | Build the query **inside SQL** from lexemes Postgres itself produced, with the question as the only bind parameter. Two safe options: (a) `to_tsquery('english', replace(plainto_tsquery('english', $1)::text, ' & ', ' | '))`; this is safe because `plainto_tsquery` output contains only quoted lexemes, and it is a common idiom; or (b) `SELECT string_agg(quote_literal(lexeme), ' | ') FROM (SELECT lexeme FROM unnest(to_tsvector('english', $1)) LIMIT 32) s` cast to `tsquery`. Either way: no string concatenation of user text in application code, lexeme cap (DOS-5), empty query returns an empty result, not an error. Hostile-input test fixture: `'`, `''`, `\`, `&|!():*<->`, `%`, `_`, NUL, 300-char single word, only stopwords, Cyrillic/CJK/emoji | M1 |
| SQL-2 | T, E | Identifiers and settings built with string formatting: `SET hnsw.ef_search = <n>`, `SET search_path`, schema names `rag_rN`, table names from the bundle manifest. `SET` does not accept bind parameters, which tempts f-strings | Med | High (in `ops`, which has DDL) | `SELECT set_config('hnsw.ef_search', $1::text, true)` inside the transaction; identifiers via `psycopg.sql.Identifier`; schema and table names checked against a fixed allowlist / regex `^rag_r[0-9]+$` before use. `ef_search` and `config` values come from server config, never from the request | M1 (ef_search M2), M5 (import) |
| SQL-3 | T | Other parameters: `config` enum, `k`, `questionId`, `type`, `subset`, `missed`, `page`, run UUIDs, sort keys | Low | Low | class-validator DTOs with `whitelist` and `forbidNonWhitelisted` (unknown fields rejected), enums, `@IsUUID`, `@IsInt` with min/max; sort columns from an allowlist map; all SQL in `pg` uses `$n` parameters | M1, M3 |
| CSRF-1 | S, D | No cookies, so classic CSRF has nothing to steal. The real risk is **cross-site abuse**: a third-party page makes its visitors' browsers POST to `/api/ask`, spreading load over many real IPs to evade per-IP limits. A `text/plain` POST is a "simple" request and is sent without a preflight | Low | Med | `web` rejects `/api/*` POSTs unless `Content-Type` is exactly `application/json` (415), and rejects requests whose `Origin` header is present and not the site's own origin, or whose `Sec-Fetch-Site` is `cross-site` (403). No CORS headers at all (same origin only). Non-browser scripts are still subject to rate limits | M1 |

### 6.5 Database privileges and the release import

| ID | STRIDE | Threat | L | I | Mitigation | M |
|---|---|---|---|---|---|---|
| DB-1 | E, T | A bug in `api` or `ml-serve` (or a leaked runtime password) lets a visitor modify or drop data | Low | Med | Roles, created by a versioned init migration: `rag_owner` (owns schemas and tables, used by `migrate` only; not superuser), `ops` (CREATE on the database for new `rag_rN` schemas; used by the `ops` one-shot only), `api_ro` (USAGE + SELECT on the active `rag_rN`; INSERT and DELETE on `public.request_timing` plus USAGE on its sequence; nothing else), `ml_ro` (USAGE + SELECT only). `ALTER DEFAULT PRIVILEGES FOR ROLE ops ...` so each new release schema grants SELECT automatically. Per-role `statement_timeout = 2s`, `idle_in_transaction_session_timeout`, `CONNECTION LIMIT` (api 6, ml 5). `postgres` superuser used only by the image's first-boot init and break-glass. Integration test: as `api_ro`, `INSERT INTO chunk`, `CREATE TABLE`, `DROP` all fail | M1 |
| DB-2 | E | Activation via `ALTER ROLE api_ro SET search_path = rag_rN, public` requires privilege over another role. Granting `ops` `CREATEROLE` or superuser to make it work would give the import job power to create or alter roles | Med | Med | On Postgres 16+: `GRANT api_ro, ml_ro TO ops WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`, which lets `ops` alter those roles' settings without acting as them (verify exactly which privilege `ALTER ROLE ... SET` requires on PG17 before relying on it). If that is not enough, use a fixed schema `rag_live` of views re-pointed in one transaction instead of role settings. Never use superuser for imports | M5 (round trip in CI from M5 work) |
| DB-3 | T | `CREATE EXTENSION vector` needs elevated rights | Low | Low | Done once in the superuser init script, not granted to `rag_owner` (verify whether pgvector is a trusted extension in the pinned version) | M1 |
| DB-4 | T, E | Tampered or malformed release bundle imported with DDL rights: wrong data shown (A4), a crafted manifest smuggles identifiers into SQL (SQL-2), tar path traversal writes outside the work dir, a gzip bomb fills the disk | Low | High | Verify **before parsing anything**: the bundle's sha256 must match a value committed to the repo (e.g. `releases/rN.sha256`, added by PR), not one read from the same release page. Then verify each file's sha256 from the (now trusted) manifest. Use client-side `COPY ... FROM STDIN` via psycopg (never server-side `COPY FROM 'file'`, which needs `pg_read_server_files`). If a tar is used, Python 3.12 `tarfile` with `filter="data"`. Stream decompression with a byte cap per file (manifest size + margin). Table and schema names from a fixed allowlist, not from the manifest. Import into a new schema only, verify (counts, hashes, ANN parity, FTS smoke), then activate (ADR-022) | M5 |
| DB-5 | I | DB credentials in the wrong service: a shared env block gives `api` the `ops` or superuser password | Med | Med | Each service lists only the variables it needs in its own `environment:` block (no shared `env_file` for all services). Verify how Coolify scopes compose env vars across services | M1 (compose), M5 |

### 6.6 Supply chain

| ID | STRIDE | Threat | L | I | Mitigation | M |
|---|---|---|---|---|---|---|
| SC-1 | T, E | GitHub Action compromised or retagged (as with the 2025 `tj-actions/changed-files` incident): steals tokens or pushes a malicious image to GHCR | Med | High | Pin every action by full commit SHA with the version in a comment; Dependabot (free) for `github-actions` updates. Top-level `permissions: contents: read`; `packages: write` only on the publish job, which runs only on `push` to `main` (never on `pull_request`, never `pull_request_target`). `actions/checkout` with `persist-credentials: false`. No repo secrets other than `GITHUB_TOKEN` (no Coolify token, matching ADR-023's manual deploy). Optional: `zizmor` (MIT) lint of workflow files in CI | M1 |
| SC-2 | T | GHCR image replaced under a mutable tag (`sha-<gitsha>` tags are mutable too) | Low | High | `docker-compose.prod.yml` references images by `@sha256:` digest, copied from the publish job's output; `docs/deploy.md` records digests. Optional: `actions/attest-build-provenance` (free for public repos) and `gh attestation verify` before deploy | M5 |
| SC-3 | T, E | Base images (`node:24-slim`, `python:3.12-slim`, `pgvector/pgvector`, `ghcr.io/ggml-org/llama.cpp:server-*`, dbmate) change under their tags or carry known CVEs | Med | Med | Pin by digest in every `FROM` and `image:`; Dependabot `docker` updates; Trivy image scan in CI failing on fixed CRITICAL/HIGH, with `.trivyignore` entries justified in comments | M1 (pins), M5 (digests for upstream llm/db images) |
| SC-4 | T | HF downloads at a mutable ref: a branch or tag name (`main`, `v1`) can be moved by the repo owner or an attacker who compromises it | Low | Med | `revision=` is always a full 40-hex commit SHA for every model, tokenizer and dataset file; the GGUF, the bge ONNX file, the generator tokenizer files and the dataset Parquet files each have a sha256 committed in the repo and checked after download (`.part`, verify, atomic rename, as in ADR-025). `llm-init` refuses to start `llm` on mismatch | M2 (dataset, ONNX), M4 (GGUF) |
| SC-5 | E | Malicious or malformed model files. GGUF: llama.cpp has had memory-safety bugs in its GGUF parser, so a crafted file could compromise the `llm` container. ONNX: protobuf, no pickle, but the `onnx` Python package had path traversal in external-data loading. Torch `.bin` / `.pt`: pickle, arbitrary code execution on load | Low (official orgs, pinned hashes) | High on the dev machine, Med on the VPS | Only load files whose sha256 matches the pin; prefer `safetensors` for every torch model in `ml-cli` (`use_safetensors=True` where the loader supports it; fail if a pinned repo has only `.bin`); pin `torch>=2.6` (where `torch.load` defaults to `weights_only=True`; earlier versions also had a `weights_only` bypass); keep llama.cpp on a recent pinned build and bump it when a security fix lands; `llm` runs non-root with `read_only: true` rootfs (verify the upstream image supports it), `cap_drop: [ALL]`, `no-new-privileges`, models volume mounted read-only | M2 (ml-cli), M4 (llm) |
| SC-6 | E | HHEM requires `trust_remote_code=True`: arbitrary Python from the HF repo runs on the dev machine and in any CI job that runs it. Its code may also call `from_pretrained("google/flan-t5-base")` without a revision, i.e. an unpinned download | Low | High (dev machine, CI token) | Pin HHEM to a commit SHA and review that commit's `.py` files once (record the SHA and review date in `lessons.md`); check whether it pins flan-t5-base and, if not, pre-download flan-t5-base at a pinned SHA and point HF to it with `HF_HUB_OFFLINE=1`. Run HHEM only in a job with `permissions: contents: read`, no secrets, no `packages: write`. Never in the serving images | M4 |
| SC-7 | T, E | Dataset file parsing: pyarrow before 14.0.1 deserializes arbitrary Python objects from crafted Parquet/IPC extension types (CVE-2023-47248) | Low | High (dev) | Pin `pyarrow>=14.0.1` (any current version) and verify Parquet sha256 before reading (SC-4) | M2 |
| SC-8 | T, E | npm / PyPI dependency compromise (install-script worms such as the 2025 npm "Shai-Hulud" incidents) or known-vulnerable framework versions (for example the December 2025 React Server Components RCE, CVE-2025-55182, which affected Next.js App Router apps) | Med | High | `npm ci` from a committed lockfile; `ignore-scripts=true` in `.npmrc` where builds allow it; Python locks with hashes (`pip-compile --generate-hashes` or `uv lock`) and `--require-hashes` installs; Dependabot for npm, pip, docker, actions; `npm audit --audit-level=high` and `pip-audit` in CI; Trivy fs scan; pin Next.js/React to a patched release and treat framework advisories as must-fix. Do not rely on Next.js middleware as a security boundary (CVE-2025-29927 bypassed it via a header); the proxy allowlist belongs in the route handler | M1 |
| SC-9 | T | License drift (oss-only): a dependency or model with a non-OSI or "community" license enters the tree | Low | Low (compliance) | License scan in CI as in `oss-bom.md` (`license-checker`, `pip-licenses`, `trivy fs --scanners license`) with an allowlist; model licenses re-checked at pin time. Note: the `gitleaks-action` GitHub Action requires a license key for organization accounts; run the MIT `gitleaks` binary directly to stay key-free | M1 |
| SC-10 | I | Secrets or `.env` committed to the public repo | Med (single owner, fast pace) | Med | `.env` in `.gitignore`; `.env.example` with placeholders only (`change-me`); gitleaks on every push and PR, plus a one-time full-history scan before the repo goes public | M1 |
| SC-11 | T, I | Native code and telemetry in Python wheels. `hf-xet` (Rust extension, 11 MB `hf_xet.abi3.so`) arrives in ml-serve and ml-cli as a dependency of `huggingface_hub`, itself pulled in by `tokenizers`; it is a native binary we never call (our downloads use the stdlib, `ml fetch`), and checked: importing `tokenizers`, `onnxruntime` and our serving modules loads neither `huggingface_hub` nor `hf_xet`. ONNX Runtime 1.32 contains a 1DS telemetry component (it logs "Failed to persist telemetry device ID" at import) | Low | Low to Med | Hash-locked installs, pip-audit and Trivy on the images; `onnxruntime.disable_telemetry_events()` before every session; ml-serve and ml-cli sit on networks without egress, so nothing can leave even if a component tried (whether ORT sends anything on Linux is not verified). Revisit: drop `huggingface_hub`/`hf-xet` from ml-serve if `tokenizers` makes them optional | M2 |

### 6.7 Data and privacy

| ID | STRIDE | Threat | L | I | Mitigation | M |
|---|---|---|---|---|---|---|
| PRIV-1 | I | Question text persisted somewhere the design did not intend | Med | Med | Default confirmed: do not store question text; `request_timing` holds config, k, timings and status only, no IP. Enumerated leak paths and their fixes: (a) **Postgres logs**: `log_min_duration_statement = 500ms` logs slow statements *with bind parameter values* by default, which would put question text into the db log. Set `log_parameter_max_length = 0` and keep `log_parameter_max_length_on_error = 0`. (b) **Application logs**: pino/nestjs-pino and uvicorn must not log request bodies; redact `question` in error logs; FastAPI/Pydantic 422 errors include an `input` field, so ml-serve must not log or return it. (c) **llama-server**: no `--verbose`/high log verbosity in prod (prompts would be logged); `--no-slots` (EXP-2) stops `/slots` from exposing in-flight prompts. (d) **Answer cache**: dataset question ids only (PI-1). Test: run an ask with a marker string, then `grep` all container logs and `pg_stat_statements`-free db logs for it; expect zero hits | M1 (logging config), M4 (llm, test), M5 (re-run on VPS) |
| PRIV-2 | I | Question text in URLs ends up in Traefik access logs (F4), browser history and `Referer` | Med (easy to add a "share this question" link) | Med | Questions only in POST bodies (already designed). Shareable links may carry a HotpotQA `questionId` only, never free text. No GET endpoint accepts free text (`/api/questions` filters are enums). `Referrer-Policy: strict-origin-when-cross-origin` (or `no-referrer`). Playwright check: after a free-text ask, `location.href` does not contain the question | M1, M4 |
| PRIV-3 | I | Visitor IPs: held in memory by the rate limiter (transient) and in Traefik access logs (retention managed by Coolify, F4). IPs are personal data under GDPR | High (logs exist) | Low | README privacy note: what is logged (IP, URL, time by the proxy; timings without question text by the app), why (abuse prevention), retention. Hamza confirms the Traefik log retention/rotation on the host (open question). The app never persists IPs | M5 |
| LIC-1 | (compliance) | CC BY-SA 4.0 attribution and ShareAlike for HotpotQA/Wikipedia text in the UI, fixtures and release bundles | n/a | Low | As in `oss-bom.md`: footer attribution, per-passage title + license notice, `LICENSE`/NOTICE in `data/fixtures/` and inside every bundle, bundle release notes state CC BY-SA 4.0 and "modified: deduplicated". Not a security control; tracked here so the audit checks it | M1 (UI, fixture), M5 (bundle) |

### 6.8 Secrets, configuration, transport

| ID | STRIDE | Threat | L | I | Mitigation | M |
|---|---|---|---|---|---|---|
| CFG-1 | I | Secrets in images or the client bundle: build args baked into layers, server env vars exposed through `NEXT_PUBLIC_*` | Low | Med | Images built in GitHub Actions without secrets (no secret is needed to build). In Coolify, secrets are runtime env vars, not build variables. No `NEXT_PUBLIC_` variable carries a URL or token for internal services. Trivy secret scanner on images | M1, M5 |
| CFG-2 | I, E | Weak or reused secrets | Low | Med | Secrets: `POSTGRES_PASSWORD` (superuser), `RAG_OWNER_PASSWORD`, `OPS_PASSWORD`, `API_RO_PASSWORD`, `ML_RO_PASSWORD`, `INTERNAL_TOKEN` (dev/CI only, EXP-7), `LLM_API_KEY` (EXP-2). Each random, 32+ chars, different per environment; generate them in Coolify (Coolify's `SERVICE_PASSWORD_*` magic variables may generate them automatically for compose resources: verify) | M5 |
| CFG-3 | T, I | Missing transport and browser hardening | Low | Low | HTTPS only via Coolify/Traefik (Let's Encrypt), HTTP redirected to HTTPS; headers from `web`: `Strict-Transport-Security: max-age=31536000` (add `includeSubDomains` only if every `*.hamzabuilds.dev` host is HTTPS, which is Hamza's call), CSP (XSS-2), `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `frame-ancestors 'none'` (plus `X-Frame-Options: DENY`), `Permissions-Policy` denying camera/mic/geolocation. Check that SSE responses keep `Cache-Control: no-cache, no-transform` (prevents proxy transformation, also a correctness item) | M1 (headers), M5 (TLS check) |
| CFG-4 | E | Container hardening | Med (defaults are root) | Med | All own images: non-root `USER`, minimal base, no shell tools beyond need, `HEALTHCHECK`. In compose: `read_only: true` with a `tmpfs` for `/tmp` where the runtime allows it (web, api, ml-serve), `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, no `privileged`, no Docker socket mounts | M1 (Dockerfiles), M5 (compose prod) |
| CFG-5 | R | No way to tell what happened during abuse or an incident | Low | Low | Structured logs with a request id propagated web -> api -> ml -> llm (header), status codes, rejection reason (429/503 kind), timings, client IP **hashed with a daily-rotating salt** (enough to see "one source did this", not linkable over days). `public.release` records each import (who ran it, bundle sha256, time) | M1, M5 |

---

## 7. Mitigations that must land in M1 (prioritized)

M1 is not deployed, but these are cheap to build in from the start and costly to retrofit.

1. **FTS OR-query built inside SQL** from Postgres-produced lexemes, one bind parameter,
   lexeme cap, plus the hostile-input test fixture (SQL-1, DOS-5).
2. **Client IP rule**: `web` takes the rightmost XFF entry, sends `X-Client-IP`
   (overwriting client values); `api` keys limits only on it, IPv6 by /64, missing header
   goes to a strict shared bucket. Unit tests with forged headers (DOS-1).
3. **Proxy allowlist in the `web` route handler**: fixed path/method map, header allowlist,
   16 KB body cap, `application/json` only, Origin / `Sec-Fetch-Site` check (EXP-6, CSRF-1).
4. **Least-privilege DB roles** in the first migration (`rag_owner`, `ops`, `api_ro`,
   `ml_ro`), per-role timeouts and connection limits, and the negative integration test
   (DB-1, DB-3). Separate env vars per service (DB-5).
5. **Text-only rendering** of passages and questions, ESLint `react/no-danger` as error,
   highlighting via React elements, XSS fixture in the Playwright smoke test (XSS-1).
6. **Security headers and CSP** in `web` (XSS-2, CFG-3).
7. **Input normalization**: UTF-8 byte cap, control/NUL stripping, DTO whitelist with
   unknown fields rejected; generic error filter in api and ml-serve; FastAPI docs off
   (DOS-4 part, SQL-3, EXP-3, EXP-8).
8. **No question text in logs**: Postgres `log_parameter_max_length = 0`, no body logging
   in pino/uvicorn, redaction of `question` (PRIV-1).
9. **CI baseline**: actions pinned by SHA, `permissions: contents: read`, no
   `pull_request_target`, gitleaks (binary), `npm audit`, `pip-audit`, Trivy fs + license
   scan, Dependabot, lockfiles with hashes, base images pinned by digest (SC-1, SC-3, SC-8,
   SC-9, SC-10).
10. **Compose shape that matches prod**: no `ports:` except `web` (and `db` only in a
    dev-only override file bound to `127.0.0.1`), `backend` network `internal: true`,
    non-root images, `cap_drop`, `no-new-privileges`, log rotation (EXP-4, EXP-5, CFG-4,
    DOS-8).

## 8. Security acceptance criteria to add to the milestones

M1
- [ ] Hostile FTS inputs (fixture list in SQL-1) return 200 with results or an empty list,
      never 500; a test asserts no application code concatenates user text into tsquery.
- [ ] As `api_ro` and `ml_ro`: INSERT/UPDATE/DELETE on corpus tables, CREATE, DROP all fail
      (integration test). `api_ro` can INSERT/DELETE `public.request_timing` only.
- [ ] `web` returns 404 for `/api/internal/answer`, `/api/%2e%2e/internal/answer`, and any
      path not in the allowlist, without calling `api` (unit test with a mock upstream).
- [ ] A forged `X-Forwarded-For: 203.0.113.9, <x>` and a client-sent `X-Client-IP` do not
      change the rate-limit key (unit test on the `web` header logic and the `api` guard).
- [ ] POST with `Content-Type: text/plain` gets 415; POST with `Origin: https://evil.example`
      gets 403.
- [ ] Response headers on `/` include CSP, HSTS, nosniff, Referrer-Policy, frame-ancestors.
- [ ] A passage fixture containing `<img src=x onerror=...>` renders as literal text
      (Playwright).
- [ ] CI runs gitleaks, npm audit, pip-audit, Trivy (fs, license); all actions pinned by
      SHA; workflow `permissions` set explicitly.
- [ ] `docker compose config` of the prod-shaped file shows no `ports:` except `web`.

M2
- [ ] Dataset Parquet, bge ONNX and tokenizer files pinned by commit SHA and sha256
      committed in the repo; download refuses on mismatch.
- [ ] `ml-cli` loads torch models via safetensors only; `torch>=2.6`, `pyarrow>=14.0.1`.

M3
- [ ] `/api/runs*` pagination and `compare` inputs bounded (DOS-7); eval `answer`/`notes`
      fields rendered as text.

M4
- [ ] llama-server started with `--no-webui`, `--no-slots`, `--api-key`, no `--props` /
      `--slot-save-path` (flags verified against the pinned build's `--help`); `llm` and
      `llm-init` non-root, models volume read-only in `llm`.
- [ ] `/internal/answer` absent when `INTERNAL_ROUTES_ENABLED` is unset (e2e test: 404).
- [ ] Question over the token cap gets 422 before admission.
- [ ] Abort loop from one IP: never more than one generation attributed to that IP; a
      second IP's ask is served after at most one job (DOS-3 test with the fake llm).
- [ ] Fake-llm answer with HTML/Markdown/`javascript:` link renders literally; out-of-range
      citations produce `invalid_output`.
- [ ] Marker-string privacy test: no hit in any container log or in the db log (PRIV-1).
- [ ] HHEM commit SHA reviewed and recorded; flan-t5-base pinned (SC-6).

M5 (deploy; pre-deploy audit produces `docs/security-report.md`)
- [ ] Exposure check script passes: no Traefik router labels on api, ml-serve, llm, db;
      from outside the VPS, `nmap` of the VPS shows no new open ports and the
      Coolify-generated hostnames of internal services return 404.
- [ ] Through the real Traefik, a forged `X-Forwarded-For` does not evade the rate limit.
- [ ] Prod compose references every image by digest; digests recorded in `docs/deploy.md`.
- [ ] Bundle import refuses a bundle whose sha256 differs from the committed value, and a
      manifest naming a table outside the allowlist.
- [ ] Traefik version and timeouts recorded; Docker log rotation confirmed on the VPS.
- [ ] TLS valid, HTTP redirects to HTTPS, headers present on the live site.
- [ ] Marker-string privacy test repeated on the VPS (excluding Traefik logs, which see
      no question text because questions are POST bodies).
- [ ] No high or critical finding open without a recorded acceptance.

M6
- [ ] Any LLM-generated retrieval query goes through the same validation as user input.

## 9. Residual risks accepted for a portfolio demo

- **Distributed ask exhaustion.** Many IPs (or IPv6 /64 rotation across several prefixes)
  can keep the generation queue full; legitimate visitors get honest 503s. Bounded by the
  global cap and daily budget; no WAF/CDN (F2) and no CAPTCHA by choice.
- **Prompt injection succeeds sometimes.** The model can be talked into saying silly or
  offensive things in up to 200 characters, shown only to the person who asked. Mitigated
  by labeling and text-only rendering, not prevented.
- **Origin IP is public** (DNS-only). Volumetric network DoS is OVH's anti-DDoS problem,
  not this project's.
- **In-memory limiter state is lost on restart** (ADR-018); a restart resets everyone's
  quota.
- **Release integrity relies on Hamza's GitHub account** (bundle hash committed to the same
  repo that hosts the release). A compromised account defeats it; 2FA on the account is
  the control.
- **Shared host.** A container escape in `llm` (e.g. a llama.cpp parser bug) would reach a
  host that runs other apps. Mitigated by pinned hashes, non-root, dropped caps; not by a
  separate VM.
- **Model output quality and faithfulness** are measured and disclosed, not guaranteed.

## 10. Verify list (third-party behavior this model depends on)

| # | Item | Where it matters |
|---|---|---|
| V1 | Coolify's Traefik: version, `forwardedHeaders` (insecure / trustedIPs), entrypoint timeouts, access-log rotation | DOS-1, DOS-6, PRIV-3 |
| V2 | Whether the Next.js standalone server modifies `X-Forwarded-For` before the route handler sees it | DOS-1 |
| V3 | Coolify compose: keeps custom networks and `internal: true`; which network Traefik joins; honors `traefik.enable=false`; env var scoping per service; keeps `logging:` options; `SERVICE_PASSWORD_*` generation | EXP-1, EXP-5, DB-5, DOS-8, CFG-2 |
| V4 | llama-server flags in the pinned build: `--no-webui`, `--no-slots`, `--api-key` (and which endpoints stay public), `--props` default, `--slot-save-path`; whether `/tokenize` bypasses the slot; prompt logging at default verbosity | EXP-2, DOS-4, PRIV-1 |
| V5 | Postgres 17: privilege needed for `ALTER ROLE other SET search_path`; whether `vector` is a trusted extension | DB-2, DB-3 |
| V6 | Whether the pinned HHEM code downloads flan-t5-base without a revision | SC-6 |
| V7 | Whether the upstream llama.cpp image runs with `read_only: true` and as non-root | SC-5 |
| V8 | Next.js nonce-based CSP pattern in the pinned version and its rendering cost | XSS-2 |

## 11. Open questions for Hamza

1. **Free-text asks**: keep free text (default proposal in plan open question 4), or
   picker-only? Free text is the main source of prompt-injection screenshots and
   token-expensive inputs. Recommendation: keep it, with the label, the token cap and an
   env kill switch.
2. **Daily ask budget**: OK to add a global daily cap (e.g. 500 asks/day, env-tunable)
   that shows "demo budget reached, browse stored answers"? It bounds CPU burn on the
   shared box.
3. **Traefik access logs**: where are they stored on the host, are they rotated, and for
   how long are they kept? The README privacy note needs the retention.
4. **IPv6**: does `rag-eval-lab.hamzabuilds.dev` get an AAAA record? If yes, rate limits key
   IPv6 by /64 (planned either way).
5. **Coolify dashboard and host**: is the Coolify UI (port 8000) reachable from the
   internet, and is SSH key-only? Out of this project's scope, but every project on the
   box inherits that exposure.
6. **2FA on GitHub** for the account that owns the repo, GHCR packages and releases:
   enabled? The release-integrity argument assumes it.
7. **HSTS `includeSubDomains`**: are all `*.hamzabuilds.dev` hosts HTTPS-only? If unsure,
   ship HSTS without it.

### Answers from Hamza (2026-12-05)

- IPv6: no AAAA record. Clients arrive over IPv4 only; the per-/64 bucketing stays in the
  code (harmless) but is not exercised in prod.
- Coolify dashboard: reachable from the internet. Recommended (Hamza's action, host-level,
  outside this repo): Coolify 2FA enabled by Hamza on 2026-12-05. Still recommended: strong
  unique password, keep Coolify updated, and if possible serve it only on its HTTPS domain
  with port 8000 closed in the firewall.
- GitHub 2FA: enabled by Hamza on 2026-12-05. Release bundles, GHCR images and CI all
  trust this account, so this lowers the SC residual risk ("release integrity depends on
  Hamza's account" stays accepted, at normal level).
- DNS: wildcard `*.hamzabuilds.dev` in Cloudflare (DNS-only). A wildcard does not make
  every host HTTPS-only, so HSTS is sent WITHOUT `includeSubDomains` and without preload.
- Still open: SSH key-only?, Traefik access-log location and retention.
