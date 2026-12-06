from __future__ import annotations

import importlib.util
import os
from pathlib import Path

import pytest

# ml-serve loads the bge model at startup unless told not to. Tests that need a model
# pass `embedder_loader` to create_app explicitly; everything else runs fts-only.
os.environ.setdefault("ML_LOAD_MODEL", "0")

_HERE = Path(__file__).resolve()
# apps/ml/tests/conftest.py -> repo root is parents[3] in a checkout.
REPO_FIXTURES = _HERE.parents[3] / "data" / "fixtures" if len(_HERE.parents) > 3 else _HERE

CLI_MODULES = ("torch", "sentence_transformers", "ranx", "pyarrow")


@pytest.fixture(scope="session")
def fixtures_dir() -> Path:
    """data/fixtures in a checkout, /app/data/fixtures in the test image."""
    env = os.environ.get("FIXTURES_DIR")
    if env and Path(env).exists():
        return Path(env)
    return REPO_FIXTURES


def _cli_missing() -> list[str]:
    return [m for m in CLI_MODULES if importlib.util.find_spec(m) is None]


def models_dir() -> Path:
    return Path(os.environ.get("MODELS_DIR", "/cache"))


def pytest_collection_modifyitems(config, items):
    """cli/models tests skip where their dependencies are absent (the ml-serve test
    image), and fail instead when the job says they must run (REQUIRE_*=1), so a CI job
    cannot pass by silently skipping them."""
    missing = _cli_missing()
    no_models = not (models_dir() / "BAAI").exists()
    for item in items:
        if "cli" in item.keywords and missing:
            if os.environ.get("REQUIRE_CLI_TESTS") == "1":
                raise pytest.UsageError(f"REQUIRE_CLI_TESTS=1 but missing: {missing}")
            item.add_marker(pytest.mark.skip(reason=f"ml-cli venv needed ({missing})"))
        if "models" in item.keywords and no_models:
            if os.environ.get("REQUIRE_MODEL_TESTS") == "1":
                raise pytest.UsageError(f"REQUIRE_MODEL_TESTS=1 but no models in {models_dir()}")
            item.add_marker(pytest.mark.skip(reason=f"no pinned models in {models_dir()}"))
