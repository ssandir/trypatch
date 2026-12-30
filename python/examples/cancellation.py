from shared import Report, build_report

# region cancellation
import asyncio
import os

from trypatch import AiInvestigation, Claude, trypatch


@trypatch(
    timeout_ms=60_000,
    ai_investigation=AiInvestigation(
        investigation_provider=Claude(api_key=os.environ["ANTHROPIC_API_KEY"]),
    ),
)
async def create_report(report_id: str) -> Report:
    return await build_report(report_id)


async def create_report_for_request(report_id: str) -> Report:
    # Limits the call and its investigation together
    async with asyncio.timeout(90):
        return await create_report(report_id)


# endregion cancellation
