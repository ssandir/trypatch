/**
 * @packageDocumentation
 * @document ../docs/recovery.md
 * @document ../docs/tools.md
 * @document ../docs/mcp-servers.md
 * @document ../docs/redaction.md
 * @document ../docs/cancellation.md
 * @document ../docs/limiter.md
 * @document ../docs/memory.md
 * @document ../docs/monitoring.md
 * @document ../docs/schemas.md
 * @document ../docs/providers.md
 */
export { trypatch } from './trypatch'
export {
    TrypatchFatalError,
    TrypatchConfigError,
    TrypatchCannotDetermineError,
    TrypatchUncertainResultError,
    TrypatchNoApplicableOutcomeError,
    TrypatchTimeoutError,
    TrypatchLimitedError,
} from './errors'
export { defineTool } from './investigation/aiInvestigation/tools'
export { InvestigationLimiter } from './investigation/aiInvestigation/limiter'
export type { InvestigationLimiterLike, InvestigationLimiterOptions } from './investigation/aiInvestigation/limiter'
export type { InvestigationMemoryOptions, InvestigationMemoryStore } from './investigation/aiInvestigation/memory'
export type {
    Tool,
    ToolDefinition,
    ToolHandler,
    ToolParameters,
} from './investigation/aiInvestigation/tools'
export type {
    AiInvestigationOptions,
    CallTiming,
    CustomErrorDefinition,
    CustomInvestigationErrorDefinition,
    CustomInvestigationOptions,
    DeployContext,
    FunctionWrapper,
    InvestigationBehavior,
    InvestigationContext,
    InvestigationTool,
    LegacyMethodDecorator,
    OutcomeSource,
    ResolvedOutcome,
    ResultTool,
    Stage3MethodDecorator,
    TrypatchAiOptions,
    TrypatchCustomOptions,
    TrypatchOptions,
} from './types'
/**
 * [flare-redact](https://www.npmjs.com/package/flare-redact) options for {@link AiInvestigationOptions.redactConfig}.
 * @group Options
 */
export type { VaultOptions } from 'flare-redact'
export type {
    ClaudeInvestigationConfig,
    InvestigationProviderConfig,
    OpenAiCompatibleInvestigationConfig,
    OpenAiInvestigationConfig,
} from './investigation/aiInvestigation/providers/types'
export type {
    McpHeaders,
    McpRemoteServerConfig,
    McpServerConfig,
    McpStdioServerConfig,
} from './investigation/aiInvestigation/mcp/types'
export type { Schema, SchemaInfer } from './schema/types'
export type { LoggerLike, LoggingOptions, LoggingVerbosity } from './logger'
