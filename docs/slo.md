# Service level objectives

Four targets for a demo on one VPS. They are **choices made before any measurement**, and no
result exists yet. Review them after 28 days of real use. Each uses only what the stack
already records (ADR-054).

| # | A visitor can expect | Target, over 28 days | Measured by |
|---|---|---|---|
| 1 | The site opens | `/healthz` answers 200 in 99 % of checks (about 6.7 h down allowed) | the uptime monitor below |
| 2 | Search answers, quickly | 99 % of valid searches have no 5xx and take at most 1 s in the api | api request log, `scripts/vps-slo.sh` |
| 3 | An ask ends properly | 95 % of asks end as answered, stored, low_relevance or no_passages | `request_timing` table, `scripts/vps-slo.sh` |
| 4 | The answer starts in time | half of the k_gen 3 generations have their first token within 15 s (the ADR-028 rule) | same |

What is left out, and why:
- Refused requests (4xx) in 2: rate limits and bad input work as designed.
- In 3, visitors who left, and asks refused by a daily limit. Asks refused before the stream
  opens (busy, breaker open) are only in the api log, not in the table. So 3 looks better than
  reality while llm is down; the monitor on `/api/health` covers that case.
- 4 does not include waiting in the queue. `vps-slo.sh` prints the queue time next to it.
- The percentiles of 4 leave timeouts out. `vps-slo.sh` prints their number: count them as misses.

Limits of the data: the api log starts again at every deploy and holds at most 30 MB, so run
`vps-slo.sh` before a deploy and note the search numbers. `request_timing` survives deploys and
keeps 30 days. With few visitors a single failure moves the percentage a lot: read the counts.

## Uptime monitor (the only alerts)

Uptime Kuma (MIT) on your own machine, not on this VPS: a monitor there goes down together with
the site. If your machine sleeps, its gaps are not downtime.

| Monitor | URL | Every | Alert when | Runbook |
|---|---|---|---|---|
| site | `https://rag-eval-lab.hamzabuilds.dev/healthz` | 5 min | not 200, twice in a row | "site down" |
| stack | `https://rag-eval-lab.hamzabuilds.dev/api/health` | 5 min | the text lacks `"db":"ok","ml":"ok","llm":"ok"`, twice in a row (keyword monitor) | "stack not ready" |

Never monitor `/api/ask`: each check would spend a generation.

## Proposal, not built: Prometheus and Grafana

Estimated cost 0.3 to 0.5 GB of RAM (system-design section 11, not measured), on a box with
about 5.5 GB for everything. The questions above are answered without it. If it is wanted for
the portfolio, the cheap form is a `/metrics` endpoint in api and ml, and Prometheus and Grafana
in a compose profile on the dev machine only. Worth doing when the runbook cannot explain an
incident, or when a second service shares the box.
