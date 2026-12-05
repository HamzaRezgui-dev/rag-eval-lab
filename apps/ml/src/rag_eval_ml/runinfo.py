"""What every run records about where and with which code it ran (system-design 6.2)."""

from __future__ import annotations

import os
import platform
from pathlib import Path
from typing import Any

from psycopg import Connection

DB_VERSIONS_SQL = """
SELECT current_setting('server_version'),
       (SELECT extversion FROM pg_extension WHERE extname = 'vector')
"""


def code_version() -> str:
    """Git SHA baked into the image at build time (`git describe --always --dirty`)."""
    return os.environ.get("CODE_VERSION") or "unknown"


def _read(path: str) -> str | None:
    try:
        return Path(path).read_text(encoding="utf-8")
    except OSError:
        return None


def _cpu_model() -> str | None:
    text = _read("/proc/cpuinfo") or ""
    for line in text.splitlines():
        if line.startswith("model name"):
            return line.split(":", 1)[1].strip()
    return platform.processor() or None


def _mem_total_mb() -> int | None:
    text = _read("/proc/meminfo") or ""
    for line in text.splitlines():
        if line.startswith("MemTotal:"):
            return int(line.split()[1]) // 1024
    return None


def _cgroup_mem_limit_mb() -> int | None:
    raw = (_read("/sys/fs/cgroup/memory.max") or "").strip()
    return int(raw) // (1024 * 1024) if raw.isdigit() else None


def cgroup_mem_peak_mb() -> int | None:
    """Peak memory of this container so far (cgroup v2 memory.peak), if readable."""
    raw = (_read("/sys/fs/cgroup/memory.peak") or "").strip()
    return int(raw) // (1024 * 1024) if raw.isdigit() else None


def host_info(threads: int | None = None) -> dict[str, Any]:
    flags = (_read("/proc/cpuinfo") or "").split()
    return {
        "label": os.environ.get("HOST_LABEL", "unknown"),
        "cpu_model": _cpu_model(),
        "logical_cpus": os.cpu_count(),
        "avx2": "avx2" in flags,
        "avx512f": "avx512f" in flags,
        "mem_total_mb": _mem_total_mb(),
        "container_mem_limit_mb": _cgroup_mem_limit_mb(),
        "threads": threads,
        "python": platform.python_version(),
        "kernel": platform.release(),
    }


def db_versions(conn: Connection) -> dict[str, str | None]:
    row = conn.execute(DB_VERSIONS_SQL).fetchone()
    return {"postgres": row[0], "pgvector": row[1]}
