import { TrypatchConfigError } from '../errors'
import type { Tool } from '../investigation/aiInvestigation/tools'
import { toJsonSchemaObject } from '../schema/utils'
import type { Schema } from '../schema/types'
import type { AiInvestigationOptions } from '../types'
import type { DecoratedFunction } from './generated/core'
import { loadCore } from './loadCore'

/** Throws {@link TrypatchConfigError} for options that no investigation could work with. */
export function createCoreFunction<S extends Schema, C> (options: AiInvestigationOptions<S, C>): DecoratedFunction {
    const { DecoratedFunction } = loadCore()
    const coreOptions = convertToCoreOptions(options)
    try {
        return new DecoratedFunction(JSON.stringify(coreOptions))
    } catch (error) {
        throw new TrypatchConfigError(error instanceof Error ? error.message : String(error))
    }
}

/** Leaves out what the core rejects because it doesn't know it, such as `fetch`. */
function convertToCoreOptions<S extends Schema, C> (options: AiInvestigationOptions<S, C>): unknown {
    const { investigationBehavior = {}, customErrors = [], investigationTools = [], mcpServers = [], resultTools = [] } = options
    return {
        investigationProvider: { ...options.investigationProvider, fetch: undefined },
        investigationBehavior: {
            allowDirectResultCreation: investigationBehavior.allowDirectResultCreation,
            allowCannotDetermine: investigationBehavior.allowCannotDetermine,
            allowUncertainResult: investigationBehavior.allowUncertainResult,
            allowNoApplicableOutcome: investigationBehavior.allowNoApplicableOutcome,
            allowSafeToolbox: investigationBehavior.allowSafeToolbox,
            systemPrompt: investigationBehavior.systemPrompt,
        },
        redactConfig: options.redactConfig,
        resultSchema: convertToJsonSchema(options.resultSchema, 'resultSchema'),
        customErrors: customErrors.map(({ name, description, errorParameterSchema }) => ({
            name,
            description,
            errorParameterSchema: convertToJsonSchema(errorParameterSchema, `customErrors entry ${name} errorParameterSchema`),
        })),
        investigationTools: investigationTools.map(describeTool),
        mcpServers: mcpServers.map(({ name, allowedTools }) => ({ name, allowedTools })),
        resultTools: resultTools.map(describeTool),
        memory: options.memory && {
            namespace: options.memory.namespace,
            confirmationsRequired: options.memory.confirmationsRequired,
            expressionRetries: options.memory.expressionRetries,
            maxNonMatchingCalls: options.memory.maxNonMatchingCalls,
        },
    }
}

function describeTool ({ name, description, parameters }: Pick<Tool, 'name' | 'description' | 'parameters'>): unknown {
    return { name, description, parameters: convertToJsonSchema(parameters, `Tool ${name} parameters`) }
}

function convertToJsonSchema (schema: Schema, label: string): unknown {
    return schema === undefined ? undefined : toJsonSchemaObject(schema, label)
}
