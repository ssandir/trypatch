import {
    jsonSchema,
    tool,
    type JSONSchema7,
    type Tool,
    type ToolExecutionOptions,
    type ToolSet,
} from 'ai'
import type { Vault } from 'flare-redact'
import { withDeadline } from '../../../../abort/withDeadline'
import { TrypatchConfigError } from '../../../../errors'
import { callTool } from '../../tools/tool'
import { toInputJsonSchema } from '../../tools/schema'
import { restoreInvestigationResponse } from '../../redact/flareRedact'
import type { InvestigationTool } from '../../../../types'
import { MAX_TOOL_NAME_LENGTH } from './constants'

type ToolExecute = (input: unknown, options: ToolExecutionOptions<unknown>) => unknown

function guardToolExecution (execute: ToolExecute, vault: Vault | undefined): (input: unknown, options: ToolExecutionOptions<unknown>) => Promise<unknown> {
    return async (input, options) => {
        // The model only ever sees redacted placeholders, so tools need the real values back,
        // and their output must be redacted before it reaches the provider.
        // Tools can hang past the investigation deadline; AI SDK only hands them the signal, it doesn't enforce it.
        const output = await withDeadline(
            () => Promise.resolve(execute(restoreInvestigationResponse(input, vault), options)),
            { signal: options.abortSignal },
        )
        return vault ? vault.redact(output) : output
    }
}

function toolsToAiSdkTools<C> (
    tools: InvestigationTool<C>[] | undefined,
    toolContext: C | undefined,
    vault: Vault | undefined,
): ToolSet | undefined {
    if (tools === undefined || tools.length === 0) {
        return undefined
    }

    return Object.fromEntries(tools.map(investigationTool => [
        investigationTool.name,
        tool({
            description: investigationTool.description,
            // callTool already validates its own input; the cast drops json-schema-to-ts's boolean and readonly variants.
            inputSchema: jsonSchema(toInputJsonSchema(investigationTool.parameters, `Tool ${investigationTool.name} parameters`) as JSONSchema7),
            execute: guardToolExecution(
                (input, options) => callTool(investigationTool, input, toolContext, { signal: options.abortSignal }),
                vault,
            ),
        }),
    ]))
}

function guardMcpTools (tools: ToolSet, vault: Vault | undefined): ToolSet {
    return Object.fromEntries(Object.entries(tools).map(([name, mcpTool]) => {
        const execute = mcpTool.execute as ToolExecute | undefined
        return [name, execute ? { ...mcpTool, execute: guardToolExecution(execute, vault) } as Tool : mcpTool]
    }))
}

function mergeTools (investigationTools: ToolSet | undefined, mcpTools: ToolSet): ToolSet | undefined {
    for (const name of Object.keys(mcpTools)) {
        if (investigationTools && name in investigationTools) {
            throw new TrypatchConfigError(`MCP tool "${name}" has the same name as an investigation tool`)
        }

        if (name.length > MAX_TOOL_NAME_LENGTH) {
            throw new TrypatchConfigError(`MCP tool "${name}" exceeds ${MAX_TOOL_NAME_LENGTH} characters; use a shorter server name`)
        }
    }

    const tools = { ...investigationTools, ...mcpTools }
    return Object.keys(tools).length > 0 ? tools : undefined
}

/** Adapts investigation and MCP tools into one AI SDK tool set; throws {@link TrypatchConfigError} on an MCP tool name that clashes or is too long. */
export function adaptToolsForModel<C> (
    investigationTools: InvestigationTool<C>[] | undefined,
    toolContext: C | undefined,
    mcpTools: ToolSet,
    vault: Vault | undefined,
): ToolSet | undefined {
    return mergeTools(toolsToAiSdkTools(investigationTools, toolContext, vault), guardMcpTools(mcpTools, vault))
}
