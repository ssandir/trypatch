import { TrypatchConfigError } from '../../../errors'
import type { Schema } from '../../../schema/types'
import { assertValidJsonSchema } from '../../../schema/utils'
import type { AiInvestigationOptions } from '../../../types'
import { validateMemoryOptions } from '../memory'
import { validateMcpServerUrls } from '../mcp/servers'

/** Throws on options that would fail every investigation, except for what the core checks itself when it gets them. */
export function validateAiInvestigationOptions<S extends Schema, C> (options: AiInvestigationOptions<S, C>): void {
    validateMcpServerUrls(options.mcpServers)
    // The type already requires `run`; this catches JavaScript callers.
    if (options.limiter !== undefined && typeof options.limiter.run !== 'function') {
        throw new TrypatchConfigError('aiInvestigation.limiter must have a run function')
    }
    if (options.memory !== undefined) {
        validateMemoryOptions(options.memory)
    }
    // Result tools' parameters are checked by defineTool.
    assertValidJsonSchema(options.resultSchema, 'resultSchema')
    for (const definition of options.customErrors ?? []) {
        assertValidJsonSchema(definition.errorParameterSchema, `customErrors entry ${definition.name} errorParameterSchema`)
    }
}
