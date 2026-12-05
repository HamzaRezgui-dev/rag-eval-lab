from __future__ import annotations

import os
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve()
# apps/ml/tests/conftest.py -> repo root is parents[3] in a checkout.
REPO_FIXTURES = _HERE.parents[3] / "data" / "fixtures" if len(_HERE.parents) > 3 else _HERE


@pytest.fixture(scope="session")
def fixtures_dir() -> Path:
    """data/fixtures in a checkout, /app/data/fixtures in the test image."""
    env = os.environ.get("FIXTURES_DIR")
    if env and Path(env).exists():
        return Path(env)
    return REPO_FIXTURES
