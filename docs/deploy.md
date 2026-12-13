# Deploying rag-eval-lab on Coolify

Target: `https://rag-eval-lab.hamzabuilds.dev`, a Docker Compose resource on the OVH VPS
(4 vCPU, 7.7 GB RAM, Coolify v4 with Traefik). Hamza performs every step on the VPS and in
Coolify; agents prepare files and never connect to the server.

How it fits together (ADR-023, ADR-050):

```mermaid
flowchart LR
  push["push to main"] --> ci["ci.yml: lint, tests, e2e,<br/>security, images"]
  ci -->|all green| pub["publish job: build, non-root check,<br/>Trivy, push sha-&lt;commit&gt;"]
  pub --> ghcr[("GHCR<br/>rag-eval-lab-{db,migrate,ml,api,web,llm}")]
  pub --> art["artifact prod-images.json<br/>(tag@digest of each image)"]
  art --> pin["scripts/pin-prod-images.mjs<br/>commit: docker-compose.prod.yml"]
  pin --> coolify["Coolify: Deploy<br/>(pulls exactly the pinned digests)"]
  ghcr -.-> coolify
```

Nothing is built on the VPS: a build there could OOM-kill the live stack (ADR-023).

Status of this guide (2026-12-13): written before the first deploy. The compose file and
the scripts are checked locally (see "What is verified" at the end); the Coolify-side
behaviours marked **verify** have not been observed yet. The release bundle import (the
corpus, vectors and stored runs) is the next step, built by the data-engineer; until then
the deployed stack is healthy but has no corpus to search.

---

## 0. One-time host preparation (before the first deploy)

### 0.1 Swapfile, 2 GB, swappiness 10 (decided 2026-12-05, ADR-020)

A safety net for short spikes (a deploy overlapping a generation), not capacity. llm, db
and ml never swap whatever this says: their `memswap_limit` equals their `mem_limit`.
On the VPS (your SSH over Tailscale):

```sh
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swappiness.conf
sudo sysctl --system
# check
swapon --show            # /swapfile, 2G
cat /proc/sys/vm/swappiness   # 10
free -m
docker info 2>&1 | grep -i swap   # must NOT print "No swap limit support"
```

If `docker info` warns "No swap limit support", the `memswap_limit` lines are not enforced
and llm/db could swap: tell the next agent before deploying (it changes ADR-020's
assumption).

Record `free -m` here before and after the first deploy (plan.md section 10 wants the
measured values):

| When | total MB | used MB | available MB | swap used MB |
|---|---|---|---|---|
| before deploy | | | | |
| after deploy, idle | | | | |

### 0.2 Disk

Hamza measured 63 GB free on 2026-12-05. The first deploy writes the GGUF (2,099,502,528
bytes) into the `gguf` volume and the bge files (268 MB) into `models`, plus the six
images. Image sizes as pulled from GHCR: not measured (the llm image is 298 MB on disk
locally; the others are not measured). Check `df -h /` before and after.

### 0.3 DNS

Nothing to do: `*.hamzabuilds.dev` is a wildcard record pointing at the VPS, Cloudflare
"DNS only" (grey cloud). Keep it grey: the api's rate limits key on the client IP that
Traefik sees (threat model DOS-1), and Cloudflare proxying would replace it with
Cloudflare's IPs. TLS comes from Let's Encrypt through Coolify's Traefik (port 80 must stay
open for the HTTP challenge).

---

## 1. Publish and pin the images

1. Push to `main` (after your usual review). `ci.yml` runs; when every job is green, the
   `publish` job builds the six images, checks they are non-root, scans them with Trivy
   (fixable HIGH/CRITICAL fail the job, as in the `images` job), pushes
   `ghcr.io/hamzarezgui-dev/rag-eval-lab-<name>:sha-<commit>` and uploads the artifact
   `prod-images` (tag@digest of each image). The job summary shows the same JSON.
2. **First time only: make the six packages public.** GHCR creates new packages as
   private, and Coolify pulls without credentials. On GitHub: your profile, Packages,
   each of `rag-eval-lab-db`, `-migrate`, `-ml`, `-api`, `-web`, `-llm`: Package settings,
   Danger zone, Change visibility, Public. (verify: the packages show "linked to
   HamzaRezgui-dev/rag-eval-lab" through the image source label.) Check from any machine
   without a login: `docker pull ghcr.io/hamzarezgui-dev/rag-eval-lab-web:sha-<commit>`.
3. Pin the run's images into the compose file, on your machine:

   ```sh
   gh run list --workflow ci --branch main --limit 3          # pick the green run
   gh run download <run id> -n prod-images -D /tmp/prod-images
   node scripts/pin-prod-images.mjs /tmp/prod-images/prod-images.json
   git diff docker-compose.prod.yml                            # 9 image lines, one commit
   make lint                                                   # includes the prod compose check
   ```

   Before deploying, the strict check must pass (every image pinned, one commit):

   ```sh
   env POSTGRES_PASSWORD=x RAG_OWNER_PASSWORD=x OPS_PASSWORD=x API_RO_PASSWORD=x \
     ML_RO_PASSWORD=x LLM_API_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
     docker compose -f docker-compose.prod.yml --profile tools config --format json \
     | node .github/scripts/check-compose-prod.mjs --require-pinned
   ```

4. Commit (`deploy: pin images to <short sha>`) and push. That commit is the deployed
   state: the digests in `docker-compose.prod.yml` at that commit are the record of what
   ran (threat model SC-2). Add a line to "Deployed releases" below.

The pin commit triggers CI again and publishes another set of images for it. That is
harmless (nothing pins them); GHCR keeps every version, delete old ones when you like.

## 2. Generate the secrets

Six values, each random and used nowhere else (threat model CFG-2). Generate them on your
machine and paste them straight into Coolify (step 5); do not write them to a file in the
repository.

```sh
for v in POSTGRES_PASSWORD RAG_OWNER_PASSWORD OPS_PASSWORD API_RO_PASSWORD ML_RO_PASSWORD LLM_API_KEY; do
  printf '%s=%s\n' "$v" "$(openssl rand -hex 32)"     # 64 hex characters each
done
```

| Variable | Used by | Requirement |
|---|---|---|
| `POSTGRES_PASSWORD` | db (superuser, first boot only; no service connects with it) | random, 32+ characters |
| `RAG_OWNER_PASSWORD` | migrate (dbmate, schema owner) | random, 32+ characters |
| `OPS_PASSWORD` | ops one-shot (bundle import) | random, 32+ characters |
| `API_RO_PASSWORD` | api (read-only role) | random, 32+ characters |
| `ML_RO_PASSWORD` | ml (read-only role) | random, 32+ characters |
| `LLM_API_KEY` | api and llm (same value; llm refuses to start with fewer than 32 characters, exit 64) | random, 32+ characters |

Never set `INTERNAL_ROUTES_ENABLED` or `INTERNAL_TOKEN` in production: they enable the
eval-only `/internal/answer` route (ADR-041, EXP-7). `SERVE_SUBSET` is fixed to `full` in
the compose file, not a variable.

The role passwords are read by the db init script on the **first** boot of an empty
`pgdata` volume only. Changing them later in Coolify does not change the roles: that needs
`ALTER ROLE` in the database (ask for a runbook first).

## 3. Create the Coolify resource

1. Coolify, your project, environment `production`, **+ New Resource**.
2. Source: **Private Repository (with GitHub App)** if the Coolify GitHub App has access to
   `HamzaRezgui-dev/rag-eval-lab`, otherwise **Public Repository** with
   `https://github.com/HamzaRezgui-dev/rag-eval-lab` (the repo is public). Server
   `localhost`, branch `main`.
3. Build pack: **Docker Compose** (not Dockerfile: this is seven services with their own
   networks, limits and one-shots, ADR-024). Base Directory `/`, Docker Compose Location
   `/docker-compose.prod.yml`. Coolify only pulls images; the file has no `build:`.
4. Save, then **Reload Compose File** if Coolify does not list the services. It should
   show db, migrate, models-init, ml, api, web, llm, llm-init (ops is in the `tools`
   profile and not started by a deploy; verify that Coolify does not start it).

## 4. Domains: only web

Coolify auto-assigns a random domain to new services (hosting facts, threat model F3,
EXP-1). In the service list of the resource:

- **web**: set the domain to `https://rag-eval-lab.hamzabuilds.dev:3000`. For compose
  services the `:3000` tells Coolify the container port to route to; Traefik still serves
  the site on 443 (verify: after the deploy, `scripts/vps-check.sh` prints the generated
  `loadbalancer.server.port=3000` label). If this Coolify version adds `https://` itself,
  type `rag-eval-lab.hamzabuilds.dev:3000`. One domain, one entry.
- **every other service** (db, migrate, models-init, ml, api, llm, llm-init): the domain
  field must be **empty**. Clear any generated domain and save. The compose file also sets
  `traefik.enable=false` on them as a second layer.
- There is no "Ports Exposes" or "Ports Mappings" to set: no service publishes a port
  (`docker-compose.prod.yml` has no `ports:`; published ports would bypass the host
  firewall).

## 5. Environment variables

Coolify lists the variables it finds in the compose file. Set the six from step 2. For
each: not a Build Variable (nothing is built on the VPS; there is no `NEXT_PUBLIC_*`
variable in this project), and mark it as secret/locked if your Coolify version offers it.
Do not add any other variable.

## 6. Resource settings

- **Connect to Predefined Network**: leave **off**. db, ml, api and llm must not share a
  network with other apps on the VPS (EXP-5).
- **Health check** fields of the Coolify UI: leave them empty/disabled. Each service has
  its own Docker health check in the compose file, which is what counts here:

  | Service | Check | Port | Expected | start period |
  |---|---|---|---|---|
  | web | `GET /healthz` (liveness, no dependencies) | 3000 | 200 | 20 s |
  | api | `GET /health/live` | 3001 | 200 | 20 s |
  | ml | `GET /health/live` | 8000 | 200 | 30 s |
  | llm | `GET /health` | 8080 | 200 | 180 s |
  | db | `pg_isready -U postgres -d rag` | 5432 | exit 0 | 30 s |

  Readiness for people and monitors: `https://rag-eval-lab.hamzabuilds.dev/api/health`
  (200 with `deps.db`, `deps.ml`, `deps.llm`).
- **Gzip compression** (if your Coolify version shows the option for compose resources):
  leave the default unless the smoke script warns that the ask stream looks buffered; then
  turn it off for this resource and re-run the smoke (threat model CFG-7).
- **Auto deploy**: see step 10.

## 7. Persistent storage

Named volumes, created by Coolify on the first deploy (it prefixes them with the resource
UUID; nothing to configure):

| Volume | Mounted in | Path | Holds | Size |
|---|---|---|---|---|
| `pgdata` | db | `/var/lib/postgresql/data` | corpus, vectors, eval runs, `request_timing` | not measured on `full` |
| `models` | models-init (rw), ml (ro) | `/cache` | bge-small ONNX files, sha256-checked | 268 MB |
| `gguf` | llm-init (rw), llm (ro) | `/cache` (init), `/gguf` (llm) | granite-4.0-micro Q4_K_M GGUF | 2,099,502,528 bytes |

Backups: none scheduled, on purpose. The corpus, vectors and runs are rebuilt from the
release bundle (ADR-022, ADR-024); the models are re-downloaded and re-verified by the
init one-shots; `request_timing` is disposable. Do not delete `gguf` casually: re-download
is 2.1 GB from Hugging Face.

## 8. Deploy

Click **Deploy**. Expected order (system-design 7.3):

1. `db` healthy, then `migrate` runs the SQL migrations and exits 0.
2. `models-init` downloads the bge files (first deploy) or re-verifies them (later deploys,
   no network needed), exits 0; then `ml` starts. ml reports `degraded` until a `full`
   corpus is imported (step 11).
3. `llm-init` downloads the GGUF (first deploy) or re-verifies size and sha256 (later
   deploys), exits 0; then `llm` loads the model into memory (up to the 180 s start period).
4. `api` and `web` start; web is routed by Traefik once healthy.

Download and load times on the VPS: not measured. Watch them in Coolify's logs of
`llm-init` and `llm` and note them in lessons.md.

If `llm-init` fails (Hugging Face unreachable, checksum mismatch), llm does not start but
search keeps working; redeploy later. Exit 64 from llm means `LLM_API_KEY` is missing or
shorter than 32 characters, or a `LLAMA_ARG_*` variable was added.

## 9. Verify

From your machine:

```sh
make smoke SMOKE_URL=https://rag-eval-lab.hamzabuilds.dev
# or: node scripts/smoke.mjs https://rag-eval-lab.hamzabuilds.dev [--no-ask] [--question-id <id>]
```

It checks `/healthz`, `/api/health` (db, ml, llm all `ok`), the HTTP to HTTPS redirect and
the HSTS header, one dense search on a known question (5 results, at least one gold
passage) and one streamed ask (event order, `answered` or `stored`, a non-empty answer). It
prints the client-side TTFT and total time, and warns if all tokens arrived in one read (a
buffering proxy). The ask is one real generation and counts against your IP's daily cap
(20) and the global budget (500). Until the corpus is imported (step 11), `/api/health`
shows `ml degraded` and the question lookup fails (no corpus to read it from), so the
smoke stops there; use `make smoke SMOKE_URL=... SMOKE_ARGS=--no-ask` and expect exactly
those two failures.

On the VPS (read-only; it changes nothing):

```sh
# copy scripts/vps-check.sh to the VPS (or open it from a checkout there), then:
docker ps --format '{{.Names}}  {{.Label "com.docker.compose.project"}}' | grep web
bash vps-check.sh <that project name>
```

It fails on: Traefik router labels on anything but web, any published port, memory,
memswap, cpuset, `oom_score_adj` (llm 0, db -500) or user that differs from the compose
file, a non-read-only rootfs where the file asks for one, an unhealthy service or a failed
one-shot, db/ml/api/llm sharing a network with another project's container, swap off,
swappiness not 10, and Docker without swap-limit support. Paste its output into
lessons.md the first time: several of these are Coolify behaviours nobody has seen yet.

Also:

- The padlock is valid in a browser (Let's Encrypt), and `http://` redirects.
- In Coolify, each internal service shows no domain. If Coolify generated hostnames before
  you cleared them (e.g. `*.sslip.io` or random `*.hamzabuilds.dev` names), check from your
  machine that each returns 404: `curl -sI https://<that hostname> | head -1`.
- Logs (Coolify Logs tab, or `docker logs <container>` on the VPS): no errors, no stack
  traces, no question text (PRIV-1).
- `docker stats --no-stream` on the VPS: memory per container against the limits; copy
  the numbers into plan.md section 10 (measured values) and lessons.md.

Uptime monitoring (suggestion, proportionate to a demo): monitor
`https://rag-eval-lab.hamzabuilds.dev/healthz` every 5 minutes for "the site is up", and
`/api/health` for "the stack is ready". A monitor on the same VPS cannot see the VPS go
down; Uptime Kuma (MIT) on your own machine is enough. Do not poll `/api/ask` (it spends
the generation budget).

## 10. Auto deploy

The skill's default is auto-deploy on every push through the GitHub App webhook. For this
project, deploy only on pin commits:

- Every push to `main` changes code, not the running images: the images change only when
  a commit changes `docker-compose.prod.yml`. A Coolify deploy that recreates containers
  reloads 2.1 GB into llm and re-verifies the GGUF for nothing.
- Preferred: auto-deploy **on**, with Coolify's **Watch Paths** set to
  `docker-compose.prod.yml` (verify that this Coolify version supports watch paths for
  compose resources). Otherwise: auto-deploy **off**, and click Deploy after each pin
  commit.
- CI never calls Coolify, and GitHub holds no Coolify token (threat model SC-1).

## 11. Load the data (coming next: data-engineer, `ml bundle export/import`)

Not built yet. The plan (ADR-022, system-design 2.3 and 6.5): on the dev machine,
`ml bundle export` writes the `full` corpus, bge vectors and stored runs as a checksummed
bundle, published as a GitHub Release asset. On the VPS, the `ops` one-shot
(`docker-compose.prod.yml`, profile `tools`, role `ops`) imports it into a new schema,
builds the indexes, checks counts, hashes and ANN parity, then activates it by switching
the roles' `search_path`. The exact commands, the run of `ops` from the Coolify-managed
compose file on the VPS, and the restore drill come with that step and will be added here.
Never run ingest, embedding or eval on the VPS (plan.md section 10).

After the import, re-run the smoke test, and measure on the VPS what M5 asks for (sre):
the relevance gate on `full` (ADR-044), how many gen200 questions still get their stored
answer on `full` (ADR-048), TTFT and tok/s, RAM per container (ADR-028 switch rule).

## 12. Rollback

- **Images** (code): the previous pin commit is the previous release. `git revert` the
  pin commit (or re-run `scripts/pin-prod-images.mjs` with an older `prod-images.json`;
  artifacts are kept 90 days, and older digests are in git history), push, deploy. The
  images stay in GHCR, so this needs no rebuild.
- **Schema**: migrations are forward-only (dbmate). Before rolling images back across a
  commit that added a file in `db/migrations/`, check that the older code works with the
  newer schema (`git diff <old>..<new> -- db/migrations`); if not, do not roll back
  without a plan.
- **Data release** (after step 11 exists): switch `search_path` back to the previous
  `rag_rN` schema (kept for this purpose); runbook with the import step.
- **Whole resource gone wrong**: stop it in Coolify. The other apps on the VPS are not
  affected; the volumes stay until you delete them.

## 13. Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| Pull fails, "denied" or "unauthorized" | GHCR packages still private | step 1.2 |
| A container exits 137 | out of memory (its own limit, or the host) | `docker inspect -f '{{.State.OOMKilled}}' <c>`; `free -m`; compare with the limits; do not raise limits without updating plan.md section 10 |
| llm restarts with exit 64 | `LLM_API_KEY` missing or under 32 characters, or a `LLAMA_ARG_*` variable | step 5 |
| llm never healthy | GGUF still downloading (llm-init), or loading slower than 180 s | llm-init and llm logs |
| `/api/health` shows `ml: degraded` | no `full` corpus yet, or bge files missing | step 11; models-init logs |
| Certificate not issued for minutes | DNS not resolving to the VPS, or port 80 blocked | `dig rag-eval-lab.hamzabuilds.dev`; Traefik logs in Coolify |
| Site 404 from Traefik | domain not on web, or wrong port suffix | step 4; vps-check prints the router rule and port |
| Two services claim the domain | a domain left on another service | step 4 |
| Ask answers arrive in one block | buffering between api and browser | step 6, gzip; smoke warns about it |

## 14. Checklist (coolify-deploy skill)

- [ ] 0.1 Swapfile 2 GB on, swappiness 10, `docker info` has swap-limit support
- [ ] 0.1 `free -m` recorded before the deploy
- [ ] 1 CI green on the commit; `publish` job green; `prod-images` artifact downloaded
- [ ] 1.2 Six GHCR packages public (first time)
- [ ] 1.3 `docker-compose.prod.yml` pinned, `--require-pinned` check passes, pin commit pushed
- [ ] 2 Six secrets generated, 32+ characters, not reused anywhere
- [ ] 3 Resource: repository, branch `main`, build pack Docker Compose, `/docker-compose.prod.yml`
- [ ] 4 Domain only on web: `rag-eval-lab.hamzabuilds.dev` with port 3000; every other domain empty
- [ ] 5 Six variables set, none as Build Variable; no `INTERNAL_*`
- [ ] 6 Predefined network off; Coolify UI health check left to the compose health checks
- [ ] 7 Volumes `pgdata`, `models`, `gguf` created (no backup schedule needed)
- [ ] 8 Deploy: one-shots exit 0, long-running services healthy
- [ ] 9 Padlock valid, `http://` redirects, `make smoke SMOKE_URL=https://rag-eval-lab.hamzabuilds.dev` passes (`--no-ask` and `ml degraded` until step 11)
- [ ] 9 `bash vps-check.sh <project>` passes on the VPS; output pasted into lessons.md
- [ ] 9 Generated hostnames of internal services return 404 from outside
- [ ] 9 Logs clean; `docker stats` and `free -m` after the deploy recorded
- [ ] 10 Auto-deploy limited to `docker-compose.prod.yml` (watch paths) or off
- [ ] 11 Bundle import (when built), then smoke with the ask

## 15. Deployed releases

The digests are in `docker-compose.prod.yml` at the pin commit.

| Date | Pin commit | Images from commit | Notes |
|---|---|---|---|
| | | | |

## What is verified, and what is not

Verified on the dev machine (2026-12-13, Docker Desktop off, so no image was built or run):

- `docker compose -f docker-compose.prod.yml --profile tools config` renders (Compose
  v5.4.0, no daemon needed), and `.github/scripts/check-compose-prod.mjs` passes on it;
  19 deliberate mutations of the rendered config (a published port, a router label on api,
  the internal route, llm `oom_score_adj` -500, wrong limits, a bind-mounted Docker socket,
  `:latest`, ...) are each rejected. The generator check (`check-compose-llm.mjs`) passes on
  the prod file too.
- A pinned copy (fake digests) passes `--require-pinned`; `scripts/pin-prod-images.mjs` and
  `scripts/smoke.mjs` have node tests (`make test-scripts`, also in CI's lint job): 15
  tests, the smoke script against a fake web origin.
- The publish job's push step, run with a stub `docker`, writes a manifest the pin script
  accepts; every new `run:` block passes `bash -n`. `scripts/vps-check.sh` was run against
  a stub `docker` (a clean and a broken deployment).

Not verified (needs Docker running, GitHub, or the VPS):

- The `publish` job on GitHub (login, push, digests from a real push, `imagetools
  inspect`), actionlint/shellcheck of the new steps, and its wall time (not measured).
- Coolify: that it keeps `traefik.enable=false`, `internal: true`, `cpuset`,
  `oom_score_adj`, `memswap_limit`, `read_only`, `shm_size`, the `depends_on` conditions
  and the json-file log options; which network it attaches Traefik to; the domain-with-port
  syntax; that it skips the `tools` profile; `${VAR:?}` handling in its UI; watch paths.
  `vps-check.sh` exists to check most of these after the first deploy.
- `vps-check.sh` against a real Docker engine (template output of `docker inspect`).
- `smoke.mjs` against a real stack (local or deployed).
