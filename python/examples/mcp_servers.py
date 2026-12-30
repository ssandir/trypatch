from shared import Report, build_report, read_grafana_token

# region mcp-servers
import os
from collections.abc import Generator

import httpx2
from mcp import Client, StdioServerParameters

from trypatch import AiInvestigation, Claude, DeployContext, McpServer, trypatch


class BearerToken(httpx2.Auth):
    def __init__(self, token: str) -> None:
        self.token = token

    def auth_flow(self, request: httpx2.Request) -> Generator[httpx2.Request, httpx2.Response]:
        request.headers["Authorization"] = f"Bearer {self.token}"
        yield request


database = StdioServerParameters(
    command="npx",
    args=["some-db-mcp"],
    env={"DATABASE_URL": os.environ["READONLY_DATABASE_URL"]},
)


@trypatch(
    ai_investigation=AiInvestigation(
        investigation_provider=Claude(api_key=os.environ["ANTHROPIC_API_KEY"]),
        mcp_servers=[
            McpServer(
                name="grafana",
                connect=lambda: Client("https://mcp.internal/grafana", auth=BearerToken(read_grafana_token())),
                allowed_tools=["query_logs", "get_dashboard"],
            ),
            McpServer(name="db", connect=lambda: Client(database)),
        ],
    ),
)
async def create_report(report_id: str) -> Report:
    return await build_report(report_id)


# endregion mcp-servers


# region repository
github = McpServer(
    name="github",
    connect=lambda: Client("https://api.githubcopilot.com/mcp/", auth=BearerToken(os.environ["GITHUB_READONLY_TOKEN"])),
    allowed_tools=["get_file_contents", "search_code"],
)


@trypatch(
    deploy_context=DeployContext(
        repository="https://github.com/acme/api",
        commit=os.environ["GIT_COMMIT"],  # Set by your build
    ),
    ai_investigation=AiInvestigation(
        investigation_provider=Claude(api_key=os.environ["ANTHROPIC_API_KEY"]),
        mcp_servers=[github],
    ),
)
async def refresh_report(report_id: str) -> Report:
    return await build_report(report_id)


# endregion repository
