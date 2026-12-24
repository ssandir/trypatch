import { TrypatchConfigError } from '../../../errors'
import type { Schema } from '../../../schema/types'
import { assertValidJsonSchema } from '../../../schema/utils'
import type { AiInvestigationOptions, CustomErrorDefinition } from '../../../types'
import { validateMemoryOptions } from '../memory'
import { validateMcpServers } from '../mcp/servers'
import { buildOutcomeSchema, outcomeSchemaOptions } from '../outcomeSchema'

/** Throws on options that would fail every investigation, so they surface when the decorator is applied rather than after a failure. */
export function validateAiInvestigationOptions<S extends Schema, C> (options: AiInvestigationOptions<S, C>): void {
    validateMcpServers(options.mcpServers)
    // The type already requires `run`; this catches JavaScript callers.
    if (options.limiter !== undefined && typeof options.limiter.run !== 'function') {
        throw new TrypatchConfigError('aiInvestigation.limiter must have a run function')
    }
    if (options.memory !== undefined) {
        validateMemoryOptions(options.memory)
    }
    validateCustomErrorNames(options.customErrors ?? [])
    // Throws when no outcome is possible or a Zod schema can't be converted; the envelope converts nothing, so it can't fail differently.
    buildOutcomeSchema(outcomeSchemaOptions(options))
    // Result tools' parameters are checked by defineTool.
    assertValidJsonSchema(options.resultSchema, 'resultSchema')
    for (const definition of options.customErrors ?? []) {
        assertValidJsonSchema(definition.errorParameterSchema, `customErrors entry ${definition.name} errorParameterSchema`)
    }
}

// The model picks a custom error by name, so a shared name would make it throw the wrong one.
function validateCustomErrorNames (customErrors: CustomErrorDefinition[]): void {
    const seenNames = new Set<string>()
    for (const definition of customErrors) {
        // The type already requires a string; this catches JavaScript callers.
        if (typeof definition.name !== 'string' || definition.name.trim() === '') {
            throw new TrypatchConfigError('Every aiInvestigation.customErrors entry needs a non-empty name')
        }
        if (seenNames.has(definition.name)) {
            throw new TrypatchConfigError(`aiInvestigation.customErrors has more than one entry named ${definition.name}`)
        }
        seenNames.add(definition.name)
    }
}
