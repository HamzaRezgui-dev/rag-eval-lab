# Committed release bundle hashes (trust anchor, threat model DB-4)

`ml bundle import` and `ml bundle fetch` refuse any bundle whose sha256 is not listed in
a `*.sha256` file in this folder. The folder is baked into the ml image
(`RELEASES_DIR=/app/releases`), so the value the VPS trusts is the one that went through
a commit and the CI build of the pinned image, never one read from the release page the
bundle came from (ADR-022, ADR-051).

One file per release, in `sha256sum` format (two spaces), for example `r1.sha256`:

```text
<64 lower-case hex characters>  rag-eval-lab-full-r1.tar
```

`ml bundle export` writes exactly this line next to the bundle (`<bundle>.sha256`).
Blank lines and `#` comments are allowed; any other malformed line makes the importer
refuse every bundle, so a typo cannot quietly change what is trusted.

Steps (docs/deploy.md step 11): export on the dev machine, upload the `.tar` as a GitHub
Release asset with the CC BY-SA 4.0 notice, commit `releases/rN.sha256`, let CI publish
the images, pin them, deploy, then run the `bundle-fetch` and `ops` one-shots.
