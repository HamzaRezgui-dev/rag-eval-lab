# Session log

## 2026-12-05 to 2026-12-12: scout, design, M1 to M3, start of M4
- **What happened**:
  - `/new-project` pipeline: scout gave 3 variants; Hamza picked A (HotpotQA).
  - Design approved after the VPS turned out to be 7.7 GB, not 12 GB; it was redesigned for about 5.5 GB.
  - M1, M2 and M3 were built, tested, reviewed, pushed, and CI is green. M3 ran locally
    for Hamza on dev2000 and he confirmed it works.
  - M4 started: the threat model is updated, Hamza answered the 4 open questions, and the GGUF is pinned.
  - The backend-dev's live-generation work was cut off by the session ending; it is uncommitted in the tree.
- **What changed**: see `docs/STATUS.md`; GitHub repo `HamzaRezgui-dev/rag-eval-lab`, pushed up to `0458657`.
- **Hamza's preferences not captured elsewhere**:
  - No Claude/AI attribution anywhere in commits or PRs ("I don't want claude to appear as a contributor").
    Claude trailers were stripped from history before the first push.
  - Commit author uses his normal email, not the GitHub noreply address.
  - He wants every edit shown as a VS Code diff (diff tool set to auto): use Edit/Write for project files.
  - Wants plain-language progress updates.
  - Asked for faster turnaround when a run was slow: the 4-hour rerank run was cut down at his
    request. He prefers measured scope cuts over long runs.
  - Dependabot: he didn't want the flood of major-version PRs. They were closed and the config
    now ignores majors.
  - He starts Docker Desktop himself; agents must not.
  - He confirmed that running M3 locally worked without the WSLENV export, because the containers
    had already been started with `SERVE_SUBSET`. He then added `SERVE_SUBSET=dev2000` to his `.env`.
- **Rejected or deferred ideas**:
  - Kubernetes-docs corpus and synthetic questions are stretch goals only.
  - The reranker stays offline (too slow for the 4-core VPS).
  - Live default is not hybrid: it measured worse than dense.
  - Making the eval gate a required check is deferred: he pushes straight to main, so it would only matter with PRs.
