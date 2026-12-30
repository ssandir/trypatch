# TryPatch

[TryPatch on GitHub](https://github.com/ssandir/trypatch) · [Docs](https://trypatch.dev/docs/python/)

**Production-ready error recovery.** When a function fails, `@trypatch` investigates the error immediately at runtime and returns the value the function should have returned, by running your tools or having the AI build it. If there is no correct value, the caller gets the original error.

- 🔍 **On-the-fly recovery**: the AI investigates the failed call and returns its value. [How recovery works](https://trypatch.dev/docs/python/documents/How-recovery-works.html)
- 🛡️ **Checked values**: Pydantic checks a value the AI builds against your function's return type. [Schemas](https://trypatch.dev/docs/python/documents/Schemas.html)
- 🔐 **Redaction**: secrets are replaced with placeholders before anything is sent to the AI provider. [Redaction](https://trypatch.dev/docs/python/documents/Redaction.html)
- 🔧 **Tools**: investigation tools to look around, result tools to recover (retries, fallbacks, cache reads). [Tools](https://trypatch.dev/docs/python/documents/Tools.html), [MCP servers](https://trypatch.dev/docs/python/documents/MCP-servers.html)
- 🧠 **Memory**: failures that repeat get their outcome without asking the AI again. [Memory](https://trypatch.dev/docs/python/documents/Memory.html)
- 🔀 **Sync and async**: works with both, on asyncio and Trio. [Sync and async functions](https://trypatch.dev/docs/python/documents/Sync-and-async-functions.html)
- 🤖 **Providers**: OpenAI, Claude, or any service with an OpenAI-compatible API. [Providers](https://trypatch.dev/docs/python/documents/Providers.html)

## Install

```bash
pip install trypatch
```

Requires Python 3.12 or later.

## Quick start

```python
import os

import httpx2
from pydantic import BaseModel, Field

from trypatch import AiInvestigation, OpenAi, trypatch


class Quote(BaseModel):
    price: int = Field(description="Price in the smallest currency unit, e.g. cents")
    currency: str = Field(description="ISO 4217 currency code")


@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=OpenAi(api_key=os.environ["OPENAI_API_KEY"]),
    ),
)
def get_quote(product_id: str) -> Quote:
    response = httpx2.get(f"https://pricing.example.com/products/{product_id}/quote")
    response.raise_for_status()
    # Raises if the API changes its response shape
    return Quote.model_validate_json(response.text)
```

When `get_quote` fails, the AI works out the `Quote` it should have returned. The caller gets it as if `get_quote` had succeeded. If there is no correct `Quote`, `get_quote` raises its original error.

## Documentation

- [How recovery works](https://trypatch.dev/docs/python/documents/How-recovery-works.html): outcomes, custom errors, what the AI sees, custom investigations
- [Tools](https://trypatch.dev/docs/python/documents/Tools.html): investigation and result tools, and the built-in ones
- [MCP servers](https://trypatch.dev/docs/python/documents/MCP-servers.html)
- [Sync and async functions](https://trypatch.dev/docs/python/documents/Sync-and-async-functions.html): what each kind accepts, and what runs in threads
- [Redaction](https://trypatch.dev/docs/python/documents/Redaction.html)
- [Cancellation](https://trypatch.dev/docs/python/documents/Cancellation.html): time limits and cancelled tasks
- [Limiting investigations](https://trypatch.dev/docs/python/documents/Limiting-investigations.html): limits for bursts of errors
- [Memory](https://trypatch.dev/docs/python/documents/Memory.html): reusing outcomes for failures that repeat, also across processes
- [Monitoring](https://trypatch.dev/docs/python/documents/Monitoring.html): callbacks and logging
- [Schemas](https://trypatch.dev/docs/python/documents/Schemas.html): the types the AI has to follow
- [Providers](https://trypatch.dev/docs/python/documents/Providers.html)

Every option has a docstring, so your editor shows it on hover. Only what you can import from `trypatch` directly is public; its submodules can change in any release.
