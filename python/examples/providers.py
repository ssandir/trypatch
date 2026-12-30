import os

import httpx2

from trypatch import Claude, OpenAi, OpenAiCompatible

openai = (
    # region openai
    OpenAi(api_key=os.environ["OPENAI_API_KEY"])
    # endregion openai
)

claude = (
    # region claude
    Claude(api_key=os.environ["ANTHROPIC_API_KEY"])
    # endregion claude
)

openai_compatible = (
    # region openai-compatible
    OpenAiCompatible(
        base_url="https://openrouter.ai/api/v1",
        model="google/gemini-3.8-flash",
        api_key=os.environ["OPENROUTER_API_KEY"],
        supports_structured_outputs=True,
    )
    # endregion openai-compatible
)

proxied = (
    # region http-client
    OpenAi(
        api_key=os.environ["OPENAI_API_KEY"],
        http_client=httpx2.Client(proxy="http://proxy.internal:3128"),
    )
    # endregion http-client
)
