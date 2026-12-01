import type { Schema, SchemaInfer } from '../../../schema/types'
import { parseParameter, parseWithSchema } from '../../../schema/utils'
import type { ResultTool } from '../../../types'
import { parseToolInput } from '../tools/tool'
import type { InvestigationOutcome, OutcomePayloadSchemas, ParsedOutcomePayload } from './types'

/**
 * Parses an outcome's payload with the method's own schemas, which the envelope leaves out, without running a result
 * tool; throws when it doesn't fit.
 */
export function parseOutcomePayload<S extends Schema, ResultToolLike extends Pick<ResultTool, 'name' | 'parameters'>> (
    outcome: InvestigationOutcome,
    { resultSchema, customErrors, resultTools }: OutcomePayloadSchemas<S, ResultToolLike>,
): ParsedOutcomePayload<S, ResultToolLike> {
    switch (outcome.type) {
        case 'error': {
            const definition = customErrors?.find(candidate => candidate.errorConstructor.name === outcome.error)
            if (!definition) {
                throw new Error(`Investigation returned unregistered custom error: ${outcome.error}`)
            }
            return { type: 'error', definition, parameter: parseParameter(definition.errorParameterSchema, outcome.errorSchema, `${outcome.error} parameters`) }
        }
        case 'resultTool': {
            const tool = resultTools?.find(resultTool => resultTool.name === outcome.toolName)
            if (!tool) {
                throw new Error(`Result tool ${outcome.toolName} is not registered`)
            }
            parseToolInput(tool, outcome.input)
            // callTool parses the raw input again, so a transforming schema never runs on already-parsed input.
            return { type: 'resultTool', tool, rawInput: outcome.input }
        }
        case 'result':
            return { type: 'result', result: parseWithSchema(resultSchema, outcome.result, 'investigation result') as SchemaInfer<S> }
        case 'cannotDetermine':
        case 'uncertain':
        case 'noApplicableOutcome':
            return outcome
    }
}
