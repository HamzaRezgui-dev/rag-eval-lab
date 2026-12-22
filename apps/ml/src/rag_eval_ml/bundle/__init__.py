"""Release bundles (ADR-022, ADR-051): export on the dev machine, import into a versioned
schema `rag_rN` on the VPS, activation by the runtime roles' search_path.

- sqlid: the allowlisted identifiers and the only SQL built with them (SQL-2);
- manifest: the manifest schema; archive: reading (DB-4 checks) and writing the tar;
- export: `ml bundle export`; release: import, activate, rollback, status;
- verify: hashes, ANN parity and FTS checks on loaded rows; fetch: the download one-shot.
"""
