import os
from pathlib import Path

import pytest
from dotenv import load_dotenv

load_dotenv(Path(__file__).parent / ".env")

if not os.environ.get("ANTHROPIC_API_KEY"):
    raise pytest.UsageError(
        "ANTHROPIC_API_KEY is not set. Export it or put it in python/e2e/.env; these tests make real API calls."
    )
