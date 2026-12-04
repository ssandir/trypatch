import type { FromSchema, JSONSchema } from 'json-schema-to-ts'
import { createJsonSchemaValidator, parseWithSchema } from '../../../schema/utils'
import type { OutcomeSchema } from '../outcomeSchema'

const explanationProperty = {
    explanation: { type: 'string', description: 'Why this verdict fits the current call.' },
} as const satisfies Record<string, JSONSchema>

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

const builderSchema = {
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

const learnedExpressionsSchema = {
    type: 'object',
    description: 'A matcher and builder that let later calls failing the same way get this outcome without an investigation.',
    properties: {
        matcher: { type: 'string', description: 'CEL bool expression that is true for calls failing the same way as this one, and false otherwise.' },
        builder: { ...builderSchema, description: 'Builds this outcome for any call the matcher accepts.' },
    },
    required: ['matcher', 'builder'],
    additionalProperties: false,
} as const satisfies JSONSchema
export type LearnedExpressions = FromSchema<typeof learnedExpressionsSchema>

/**
 * Adds the `memory` property a learning turn answers with next to its outcome: CEL expressions, or `null` when this
 * failure shouldn't be reused (no builder can produce the right outcome for later calls).
 */
export function withLearnedExpressions (outcomeSchema: OutcomeSchema) {
    return {
        ...outcomeSchema,
        properties: {
            ...outcomeSchema.properties,
            memory: {
                anyOf: [
                    learnedExpressionsSchema,
                    { type: 'null', description: 'This failure should not be reused for later calls.' },
                ],
            },
        },
        required: [...outcomeSchema.required, 'memory'],
    } as const satisfies JSONSchema
}

export type LearningResponse = FromSchema<ReturnType<typeof withLearnedExpressions>>

/** Validates a learning turn's response against {@link withLearnedExpressions} applied to the outcome envelope. */
export function parseLearningResponse (response: unknown, learningEnvelopeSchema: ReturnType<typeof withLearnedExpressions>): LearningResponse {
    // Ajv checked the response against the schema the type is derived from.
    return parseWithSchema(learningEnvelopeSchema, response, 'learning response') as LearningResponse
}

export const confirmationSchema = {
    type: 'object',
    properties: {
        verdict: {
            anyOf: [
                {
                    type: 'object',
                    description: 'The remembered outcome is correct for this call.',
                    properties: {
                        type: { enum: ['confirm'] },
                        ...explanationProperty,
                    },
                    required: ['type', 'explanation'],
                    additionalProperties: false,
                },
                {
                    type: 'object',
                    description: 'The remembered matcher or builder is wrong for this call: replace either or both.',
                    properties: {
                        type: { enum: ['adjust'] },
                        ...explanationProperty,
                        matcher: {
                            anyOf: [
                                { type: 'string', description: 'Replacement matcher: true for the first remembered call and false for every call the matcher must not match. Make it false for this call when this call fails differently.' },
                                { type: 'null', description: 'Keep the matcher.' },
                            ],
                        },
                        builder: {
                            anyOf: [
                                { ...builderSchema, description: 'Replacement builder: keeps the first remembered call\'s outcome, and builds this call\'s correct outcome when the matcher still accepts this call.' },
                                { type: 'null', description: 'Keep the builder.' },
                            ],
                        },
                    },
                    required: ['type', 'explanation', 'matcher', 'builder'],
                    additionalProperties: false,
                },
            ],
        },
    },
    required: ['verdict'],
    additionalProperties: false,
} as const satisfies JSONSchema
export type ConfirmationVerdict = FromSchema<typeof confirmationSchema>['verdict']

/** Validates a confirmation turn's response against {@link confirmationSchema} and returns its verdict. */
export function parseConfirmationVerdict (response: unknown): ConfirmationVerdict {
    // Ajv checked the response against the schema the type is derived from.
    return (parseWithSchema(confirmationSchema, response, 'confirmation verdict') as FromSchema<typeof confirmationSchema>).verdict
}
