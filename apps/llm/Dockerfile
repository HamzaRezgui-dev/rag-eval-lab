# llm: llama-server only, as a thin image (ADR-040, threat model SC-12).
#
# The upstream `server` image runs as root and ships curl, ffmpeg and ~380 Debian/Ubuntu
# packages (1.24 GB). This image copies only llama-server, its own libraries and the CPU
# backend variants out of the upstream image (pinned by digest), onto the same Ubuntu
# release they were built for, with the four runtime libraries they link against.
# Nothing is compiled here, so the binary is exactly upstream's build.
#
# Pinned build: b13119 (commit d2640767401fd480bd939b18209b460b57a648a4, 2026-12-09).
# It contains the CVE-2026-21869 fix (c78fb90) and is newer than b8146 (CVE-2026-27940);
# checked with the GitHub compare API on 2026-12-10. Re-check the advisories at every pin.
FROM ghcr.io/ggml-org/llama.cpp:server-b13119@sha256:e8da32ac2b1806db0afa27c50874d474cd8576437e452da17173991540b4dd41 AS upstream
# llama-server, the shared libraries it needs (symlinks kept, cp -P), and every CPU variant
# (GGML_BACKEND_DL picks the best one for the host CPU at start: zen4 on the dev machine,
# a haswell-class one on the VPS's EPYC-Milan). The `llama` multi-tool and the
# bench/cli/quantize/perplexity libraries are left out.
RUN mkdir /out && cd /app && cp -P llama-server libllama-server-impl.so libllama-common.so* \
      libllama.so* libmtmd.so* libggml.so* libggml-base.so* libggml-cpu-*.so /out/

FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd AS runtime
# libgomp1 (OpenMP, CPU backend), libssl3t64 (linked by llama-server for its HTTP client,
# never used here: no -hf, no downloads), zlib and zstd (already in the base). Upgrade
# picks up OS fixes published after the base digest (same trade-off as the other images).
# /usr/bin/pebble (Canonical's service manager) ships in the Ubuntu 26.04 base outside any
# package, so apt cannot patch it, and its Go runtime carries CVEs. Nothing here starts it.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends libgomp1 libssl3t64 \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* \
 && rm -f /usr/bin/pebble
COPY --from=upstream /out/ /app/
COPY --chmod=0755 entrypoint.sh /app/entrypoint.sh
WORKDIR /app
# nobody:nogroup. The model comes from a read-only volume; nothing is written at runtime.
USER 65534:65534
EXPOSE 8080
# No curl in this image: the health check speaks HTTP/1.0 over bash's /dev/tcp.
HEALTHCHECK --interval=10s --timeout=3s --start-period=120s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /health HTTP/1.0\\r\\n\\r\\n' >&3 && head -n1 <&3 | grep -q ' 200 '"]
ENTRYPOINT ["/app/entrypoint.sh"]
