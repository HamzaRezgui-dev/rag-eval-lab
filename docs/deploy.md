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

Status of this guide (2026-12-23): written before the first deploy; updated after the
pre-deploy audit (`docs/security-report.md`). Release 1 serves the `dev2000` corpus; `full`
is a second release (ADR-050 amendment). The compose file and
the scripts are checked locally (see "What is verified" at the end); the Coolify-side
behaviours marked **verify** have not been observed yet. The release bundle import (the
corpus, vectors and stored runs; step 11) was built on 2026-12-22 and run locally; until
a bundle is imported the deployed stack is healthy but has no corpus to search.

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

0. **Read the Next.js advisories first, before every deploy.** `npm audit` in CI missed the
   HEAD crash that 16.5.2 fixed (audit H-1, L-2): the vendor publishes before the advisory
   reaches the database npm reads. Compare `next` in `apps/web/package.json` with
   <https://github.com/vercel/next.js/releases> and
   <https://github.com/vercel/next.js/security/advisories>. If a newer patch release
   mentions a security fix, upgrade before you publish images.
1. Push to `main` (after your usual review). `ci.yml` runs; when every job is green, the
   `publish` job builds the six images, checks they are non-root, scans them with Trivy
   (fixable HIGH/CRITICAL fail the job, with the same dated waivers as the `images` job:
   `.github/trivy-waivers/`, ADR-052; they expire on 2027-01-12), pushes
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
   git diff docker-compose.prod.yml                            # 10 image lines, one commit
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
| `POSTGRES_PASSWORD` | db, first boot only: the image needs it to create the database, then the init script removes it, so the superuser has no network login | random, 32+ characters |
| `RAG_OWNER_PASSWORD` | migrate (dbmate, schema owner) | random, 32+ characters |
| `OPS_PASSWORD` | ops one-shot (bundle import) | random, 32+ characters |
| `API_RO_PASSWORD` | api (read-only role) | random, 32+ characters |
| `ML_RO_PASSWORD` | ml (read-only role) | random, 32+ characters |
| `LLM_API_KEY` | api and llm (same value; llm refuses to start with fewer than 32 characters, exit 64) | random, 32+ characters |

Never set `INTERNAL_ROUTES_ENABLED` or `INTERNAL_TOKEN` in production: they enable the
eval-only `/internal/answer` route (ADR-041, EXP-7). `SERVE_SUBSET` is fixed to `dev2000`
in the compose file, not a variable.

Coolify copies all six values into every container (`env_file: .env`; read in its source,
audit M-1). The compose file therefore sets each secret a service does not use to the
literal `not-for-this-service`, which wins over `env_file`. The six real values belong only
in Coolify's Environment Variables: never paste the placeholder there.

The role passwords are read by the db init script on the **first** boot of an empty
`pgdata` volume only. Changing them later in Coolify does not change the roles: that needs
`ALTER ROLE` in the database (ask for a runbook first).

Admin access to the database is over the local socket only, from inside the db container:

```sh
docker exec -it <db container> psql -U postgres -d rag
```

No password is asked there, and `POSTGRES_PASSWORD` does not work over the network. Do not
set a password on `postgres` again: that reopens network login for the superuser. A volume
created before 2026-12-23 keeps the old password, because the init script runs only on a
fresh volume (this concerns local volumes; production has none yet).

## 3. Create the Coolify resource

1. Coolify, your project, environment `production`, **+ New Resource**.
2. Source: **Private Repository (with GitHub App)** if the Coolify GitHub App has access to
   `HamzaRezgui-dev/rag-eval-lab`, otherwise **Public Repository** with
   `https://github.com/HamzaRezgui-dev/rag-eval-lab` (the repo is public). Server
   `localhost`, branch `main`.
3. Build pack: **Docker Compose** (not Dockerfile: this is ten services, eight of them
   started by a deploy, with their own networks, limits and one-shots, ADR-024). Base Directory `/`, Docker Compose Location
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
Do not add any other variable: Coolify would hand it to every container, and only the six
known names have a placeholder.

**verify** before deploying: the six variables hold your generated values. Coolify's current
source does not store a literal from the compose file as a variable, but if your version
shows `not-for-this-service` as a value, replace it; otherwise db would be created with it.

## 6. Resource settings

- **Connect to Predefined Network**: leave **off**. db, ml, api and llm must not share a
  network with other apps on the VPS (EXP-5).
- **Known and accepted: the backend has outbound internet access on Coolify** (ADR-053,
  audit M-2). Even with that option off, Coolify attaches every service to a network named
  after the resource, a normal bridge that its proxy also joins. `internal: true` on
  `backend` therefore does not stop db, ml, api or llm from connecting out. Other apps are
  not on that network. Accepted for the first deploy, without a host firewall rule; the
  ADR says when to revisit.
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
| `bundles` | bundle-fetch (rw), ops (ro) | `/bundles` | downloaded release bundles (step 11); deletable after an import | one bundle (dev2000: see STATUS.md) |

Backups: none scheduled, on purpose. The corpus, vectors and runs are rebuilt from the
release bundle (ADR-022, ADR-024); the models are re-downloaded and re-verified by the
init one-shots; `request_timing` is disposable. Do not delete `gguf` casually: re-download
is 2.1 GB from Hugging Face.

## 8. Deploy

Click **Deploy**. Expected order (system-design 7.3):

1. `db` healthy, then `migrate` runs the SQL migrations and exits 0.
2. `models-init` downloads the bge files (first deploy) or re-verifies them (later deploys,
   no network needed), exits 0; then `ml` starts. ml reports `degraded` until the `dev2000`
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

On the VPS (it changes nothing; to test egress it opens a TCP connection to 1.1.1.1:443 from
five containers and sends no data):

```sh
# copy scripts/vps-check.sh to the VPS (or open it from a checkout there), then:
docker ps --format '{{.Names}}  {{.Label "com.docker.compose.project"}}' | grep web
bash vps-check.sh <that project name>
```

It fails on: Traefik router labels on anything but web, any published port, memory,
memswap, cpuset, `oom_score_adj` (llm 0, db -500) or user that differs from the compose
file, a non-read-only rootfs where the file asks for one, an unhealthy service or a failed
one-shot, a secret that is not the placeholder in a container that does not use it (names
only, values are never printed), an `INTERNAL_*` variable, db/ml/api/llm sharing a network
with another app, swap off, swappiness not 10, and Docker without swap-limit support. Paste
its output into lessons.md the first time: several of these are Coolify behaviours nobody
has seen yet.

`warn` lines are the accepted deviations of ADR-053 and do not fail the script. Expect them
for db, ml, api and llm: a network that is not internal, `coolify-proxy` on that network,
and "CAN reach the internet". If they are absent, your Coolify version behaves better than
its source suggests: note it, and update ADR-053.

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
- As set up on 2026-12-27: Auto deploy "Deploy on push (webhooks)" in Coolify, and a webhook in the
  GitHub repository (push event only, `application/json`, with a secret that is also in Coolify's
  Webhooks page). The Auto deploy setting alone does nothing: the first pin after it was not
  deployed, because nothing told Coolify about the push. To check: repository Settings, Webhooks,
  Recent Deliveries; a push must show 200 and "Deployment queued".
- Watch Paths: not confirmed yet. Without it, every push to `main` restarts the stack.

## 11. Load the data: release bundle (ADR-022, ADR-051)

The corpus, its bge vectors and the stored eval runs are produced on the dev machine and
shipped as one checksummed bundle. Never run ingest, embedding or eval on the VPS (plan.md
section 10). The VPS only downloads, verifies, loads, checks and switches.

### 11.1 On the dev machine: export (Docker running, your dev stack's database)

The served corpus must have a ready bge embedding set and a complete dense run made with
those vectors (the ANN parity reference; `ml eval retrieval --config dense-bge-hnsw
--subset <S>`). Release 1 serves `dev2000` (`SERVE_SUBSET: dev2000` in the prod file), which
is also the corpus of the Eval lab's runs, so one corpus is enough:

```sh
# in projects/rag-eval-lab, CLI_UID/CLI_GID exported (and in WSLENV on WSL)
docker compose --profile tools run --rm --no-deps ml-cli bundle export \
  --subset dev2000 --out /bundles/rag-eval-lab-r1.tar
cat bundles/rag-eval-lab-r1.tar.sha256          # "<sha256>  rag-eval-lab-r1.tar"
```

It refuses to write a bundle that would not import (stored hashes differ from the rows,
no parity run, a corpus not ready).

**Release 2 (`rag-eval-lab-r2.tar`, `releases/r2.sha256`)** adds the runs of `full` to the Eval lab
and still serves `dev2000`: export with `--subset dev2000 --extra-subset full`. Nothing changes in the
prod file. An HNSW run needs one embedded corpus per database, so evaluate `full` in a database of
its own and load the dev2000 rows afterwards (lessons.md, 2026-12-27).

**Serving `full`, not now.** That needs, in order: re-measure the relevance
gate on it (ADR-044) and re-check how many stored answers still match (ADR-048); export with
`--subset full --extra-subset dev2000`; set `SERVE_SUBSET: full` in the prod file (ml and
api) and in `check-compose-prod.mjs`; then publish, pin, deploy and import. Between that
deploy and the activation, search is unavailable, because the active release has no `full`.

### 11.2 Publish and commit the hash

1. GitHub, Releases, new release (tag e.g. `data-r1`), attach `rag-eval-lab-r1.tar`.
   Release notes: "Data: HotpotQA (Yang et al., 2018), CC BY-SA 4.0; paragraph text from
   Wikipedia, CC BY-SA. Modified: deduplicated. LICENSE and NOTICE inside the bundle."
2. `cp bundles/rag-eval-lab-r1.tar.sha256 releases/r1.sha256`, commit, push. CI builds
   the ml image with `releases/` inside it; pin and deploy that publish run (step 1).
   The VPS accepts only sha256 values that are in the deployed image.

### 11.3 On the VPS: fetch, import, activate (quiet hour)

The one-shots run from the compose file Coolify deployed. On Coolify 4.7.13 (checked
2026-12-26, assumption A3 holds) that is `/data/coolify/applications/<resource uuid>/docker-compose.yaml`,
next to the `.env` holding your variables, and the project name is the resource uuid
(`docker ps --format '{{.Label "com.docker.compose.project"}}' | sort -u`). Wait until the
deployment says Finished: containers are replaced during it. The folder is readable by root
only, so use a root shell (`sudo -i`).

```sh
P=<resource uuid>
cd "/data/coolify/applications/$P"
URL=https://github.com/hamzarezgui-dev/rag-eval-lab/releases/download/data-r2/rag-eval-lab-r2.tar
SHA=dd9e2bb7d2d18e6d3d239a554177e6b940cd140819adae678c1ecf577ba636f9   # releases/r2.sha256

# 1. download (egress, no credentials); stored as /bundles/<sha256>.tar
docker compose -p "$P" --profile tools run --rm bundle-fetch "$URL" "$SHA"
# 2. verify, load into a new schema rag_rN, check, then activate (ops, needs no egress)
docker compose -p "$P" --profile tools run --rm --no-deps ops \
  bundle import "/bundles/$SHA.tar" "$SHA" --by hamza
# 3. what is active now, and the release log
docker compose -p "$P" --profile tools run --rm --no-deps ops bundle status
```

What `import` does (system-design 6.5, threat model DB-4), and stops at the first
failure without touching the live release:

1. the sha256 must be committed (in the image) and equal the file's, before the tar is
   read; tar members must be plain allowlisted files; every gzip file is checked against
   the manifest (size, sha256, decompressed size cap, decompressed sha256);
2. the migration version and every table's columns must equal the database's;
3. one transaction: create `rag_rN`, COPY every table, foreign keys, HNSW (single worker,
   192 MB), ANALYZE, then check row counts, recomputed corpus and embeddings hashes, ANN
   parity against the stored dense run (mean overlap@10 >= 0.98), an fts run replayed
   (>= 0.99) and a title smoke query; a failure rolls everything back and the release
   row says `failed` with the reason;
4. activation: `api_ro` and `ml_ro` get `search_path = rag_rN, public`; new connections
   use it, both pools roll over within 60 s (no restart); then releases older than the
   previous one are dropped, unless they were live in the last 2 minutes (open connections
   may still read them; the next activation drops them).

The JSON it prints has the measured parity, the load, index and verify times. Paste the
first one into lessons.md (r1 on the VPS: 27.14 s; dev machine: STATUS.md).
`--no-deps`: the stack is up already, and Compose must not recreate db or migrate for a one-shot.

Running it twice is safe: the bundle is reported as `already imported`, or refused with exit 3
if another release went live in between (the message names the command to use instead).
`--no-activate` imports and verifies only; then `bundle activate rag_rN --by hamza`.

| Exit code | Means |
|---|---|
| 1 | a verification failed |
| 2 | bundle refused (`refused` in the JSON says why), or a mistyped command (usage text, no JSON) |
| 3 | the release state does not allow it, e.g. another import running or a later release live |
| 4 | file, network or database problem; nothing was judged |
| 5 | export refused |
| 70 | a bug, with a traceback |

Afterwards: `docker volume rm` is not needed; the bundle file can stay in the `bundles`
volume (about the bundle's size) or be deleted with
`docker compose -p "$P" --profile tools run --rm --entrypoint rm bundle-fetch /bundles/$SHA.tar`.

After the import, re-run the smoke test, then follow `docs/runbook.md`: TTFT and tok/s, memory
per container (ADR-028 switch rule), the llama-bench sweep, the uptime monitor. The relevance gate and the stored
answers were measured on `dev2000`, the corpus served; they are re-measured with the second
release.

If the release changes the served corpus or a search method, the home page is out of date until
web is deployed again (ADR-055). On the dev machine:

1. `node scripts/home-examples.mjs https://rag-eval-lab.hamzabuilds.dev > /tmp/home-examples.json`,
   check the file, then copy it over `apps/web/lib/home-examples.json`;
2. update the number of questions (`apps/web/app/page.tsx`, `apps/web/app/layout.tsx`), the number
   of passages (`apps/web/app/page.tsx`) and the subset (`apps/web/components/home/HomeFinding.tsx`);
3. commit, push, pin and deploy (step 1).

## 12. Rollback

- **Images** (code): the previous pin commit is the previous release. `git revert` the
  pin commit (or re-run `scripts/pin-prod-images.mjs` with an older `prod-images.json`;
  artifacts are kept 90 days, and older digests are in git history), push, deploy. The
  images stay in GHCR, so this needs no rebuild.
- **Schema**: migrations are forward-only (dbmate). Before rolling images back across a
  commit that added a file in `db/migrations/`, check that the older code works with the
  newer schema (`git diff <old>..<new> -- db/migrations`); if not, do not roll back
  without a plan.
- **Data release**: the previous release schema is kept until the next activation. Look up its
  name, then name it (pools follow within 60 s; running it twice changes nothing):

  ```sh
  docker compose -p "$P" --profile tools run --rm --no-deps ops bundle status
  docker compose -p "$P" --profile tools run --rm --no-deps ops bundle rollback --to rag_rN --by hamza
  ```

  `rollback` only accepts a release that was live before; `bundle activate rag_rN --by hamza`
  takes any imported one. `bundle status` also shows the
  log. `bundle activate rag` points the site at the empty template (search answers 503
  until a release is activated again). Every switch is recorded in
  `public.release_event`.
- **Whole resource gone wrong**: stop it in Coolify. The other apps on the VPS are not
  affected; the volumes stay until you delete them.

## 13. Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| Pull fails, "denied" or "unauthorized" | GHCR packages still private | step 1.2 |
| A container exits 137 | out of memory (its own limit, or the host) | `docker inspect -f '{{.State.OOMKilled}}' <c>`; `free -m`; compare with the limits; do not raise limits without updating plan.md section 10 |
| llm restarts with exit 64 | `LLM_API_KEY` missing or under 32 characters, or a `LLAMA_ARG_*` variable | step 5 |
| llm never healthy | GGUF still downloading (llm-init), or loading slower than 180 s | llm-init and llm logs |
| `/api/health` shows `ml: degraded` | no `dev2000` corpus in the active release yet, or bge files missing | step 11; models-init logs |
| Certificate not issued for minutes | DNS not resolving to the VPS, or port 80 blocked | `dig rag-eval-lab.hamzabuilds.dev`; Traefik logs in Coolify |
| Site 404 from Traefik | domain not on web, or wrong port suffix | step 4; vps-check prints the router rule and port |
| Two services claim the domain | a domain left on another service | step 4 |
| Ask answers arrive in one block | buffering between api and browser | step 6, gzip; smoke warns about it |

## 14. Checklist (coolify-deploy skill)

- [ ] 0.1 Swapfile 2 GB on, swappiness 10, `docker info` has swap-limit support
- [ ] 0.1 `free -m` recorded before the deploy
- [ ] 1 Next.js release notes and advisories read, no newer security release (every deploy)
- [ ] 1 CI green on the commit; `publish` job green; `prod-images` artifact downloaded
- [ ] 1.2 Six GHCR packages public (first time)
- [ ] 1.3 `docker-compose.prod.yml` pinned, `--require-pinned` check passes, pin commit pushed
- [ ] 2 Six secrets generated, 32+ characters, not reused anywhere
- [ ] 3 Resource: repository, branch `main`, build pack Docker Compose, `/docker-compose.prod.yml`
- [ ] 4 Domain only on web: `rag-eval-lab.hamzabuilds.dev` with port 3000; every other domain empty
- [ ] 5 Six variables set to the generated values (none shows `not-for-this-service`), none as
  Build Variable; no `INTERNAL_*`, no other variable
- [ ] 6 Predefined network off; Coolify UI health check left to the compose health checks
- [ ] 7 Volumes `pgdata`, `models`, `gguf` created (no backup schedule needed)
- [ ] 8 Deploy: one-shots exit 0, long-running services healthy
- [ ] 9 Padlock valid, `http://` redirects, `make smoke SMOKE_URL=https://rag-eval-lab.hamzabuilds.dev` passes (`--no-ask` and `ml degraded` until step 11)
- [ ] 9 `bash vps-check.sh <project>` has no FAIL on the VPS, and its `warn` lines are only the
  ADR-053 ones; output and the Coolify version pasted into lessons.md
- [ ] 9 Generated hostnames of internal services return 404 from outside
- [ ] 9 Logs clean; `docker stats` and `free -m` after the deploy recorded
- [ ] 10 Auto-deploy limited to `docker-compose.prod.yml` (watch paths) or off
- [ ] 11 Bundle exported, uploaded as a Release asset, `releases/rN.sha256` committed and
  in the deployed image; `bundle-fetch` then `ops bundle import` exit 0; parity and
  timings pasted into lessons.md; then smoke with the ask

## 15. Deployed releases

The digests are in `docker-compose.prod.yml` at the pin commit.

| Date | Pin commit | Images from commit | Notes |
|---|---|---|---|
| 2026-12-26 | `7cdf112` | `0a2cb41` | first deploy, Coolify 4.7.13; `/api/health`: db ok, llm ok, ml degraded (no data yet) |
| 2026-12-26 | `7dd1900` | `c0e570b` | trusts data release r1; `data-r1` (dev2000) imported and active as `rag_r1` at 21:15 UTC; full smoke 7/7 |
| 2026-12-27 | `01fc093` | `9e399dd` | web redesign part 1; first deploy started by the GitHub webhook; `/search` 503 at 18:23:19 and 200 at 18:23:29 (local time); smoke 9/9 without an ask |
| 2026-12-27 | `2f5159a` | `932508c` | redesign part 2; trusts data release r2; `data-r2` (dev2000 served, runs of `full`) imported and active as `rag_r2`; smoke 9/9 without Ask |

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

Verified on 2026-12-23, on Docker 29.7.2 with Compose v5.4.0:

- With `env_file` holding six dummy secrets added to every service, as Coolify does, each of
  the ten services (one-shots and `tools` profile included) got only the secrets it uses.
- `vps-check.sh` on a real engine, against a copy of this stack with Coolify's rewrite
  (llm and the model one-shots replaced by placeholders): real `docker inspect` output, a
  leaked secret, an `INTERNAL_*` variable, a foreign container and `coolify-proxy` on the
  network, egress open and closed. No dummy secret appeared in its output.
- `migrate` applied every migration with a read-only rootfs.
- Trivy with the CI script passes on all six rebuilt images.
- The `publish` job ran green on GitHub on 2026-12-23 (run 51447074723).

Not verified (needs GitHub or the VPS):

- Coolify: that it keeps `traefik.enable=false`, `internal: true`, `cpuset`,
  `oom_score_adj`, `memswap_limit`, `read_only`, `shm_size`, the `depends_on` conditions
  and the json-file log options; which network it attaches Traefik to; the domain-with-port
  syntax; that it skips the `tools` profile; `${VAR:?}` handling in its UI; watch paths.
  `vps-check.sh` exists to check most of these after the first deploy.
- That the installed Coolify version treats `env_file`, literals and networks as its public
  source did on 2026-12-23.
- `smoke.mjs` against the deployed stack. Locally, `--no-ask` passed on `dev2000`
  (2026-12-23); the streamed ask was not run.
