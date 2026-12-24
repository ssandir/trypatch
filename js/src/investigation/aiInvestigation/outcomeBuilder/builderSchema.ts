import type { FromSchema, JSONSchema } from 'json-schema-to-ts'
import { createJsonSchemaValidator } from '../../../schema/utils'

const stepNameProperty = {
    name: { type: 'string', description: 'Identifier later expressions read the step\'s result by, as `steps.<name>`.' },
} as const satisfies Record<string, JSONSchema>

const expressionStepSchema = {
    type: 'object',
    description: 'Computes a value with CEL.',
    properties: {
        type: { enum: ['expression'] },
        ...stepNameProperty,
        expression: { type: 'string', description: 'CEL expression over the call and earlier `steps`.' },
    },
    required: ['type', 'name', 'expression'],
    additionalProperties: false,
} as const satisfies JSONSchema
export type ExpressionStepSource = FromSchema<typeof expressionStepSchema>

const toolCallStepSchema = {
    type: 'object',
    description: 'Calls an investigation tool; its result is the step\'s result.',
    properties: {
        type: { enum: ['toolCall'] },
        ...stepNameProperty,
        toolName: { type: 'string' },
        inputExpression: { type: 'string', description: 'CEL expression over the call and earlier `steps` that evaluates to the tool\'s input map.' },
    },
    required: ['type', 'name', 'toolName', 'inputExpression'],
    additionalProperties: false,
} as const satisfies JSONSchema
export type ToolCallStepSource = FromSchema<typeof toolCallStepSchema>

export const builderSchema = {
    type: 'object',
    description: 'Steps that run in order for a call the matcher accepts, then the expression that builds its outcome.',
    properties: {
        steps: { type: 'array', items: { anyOf: [expressionStepSchema, toolCallStepSchema] } },
        outcomeExpression: { type: 'string', description: 'CEL expression over the call and `steps` that evaluates to the outcome, without its explanation.' },
    },
    required: ['steps', 'outcomeExpression'],
    additionalProperties: false,
} as const satisfies JSONSchema
export type BuilderSource = FromSchema<typeof builderSchema>

const validateBuilderSource = createJsonSchemaValidator(builderSchema, 'builder')

/** Validates a builder read back from a store; throws when it doesn't fit {@link builderSchema}. */
export function parseBuilderSource (value: unknown): BuilderSource {
    validateBuilderSource(value)
    // Ajv checked the value against the schema the type is derived from.
    return value as BuilderSource
}
