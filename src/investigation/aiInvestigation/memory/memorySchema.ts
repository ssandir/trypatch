import type { FromSchema, JSONSchema } from 'json-schema-to-ts'
import type { Schema } from '../../../schema/types'
import { parseWithSchema } from '../../../schema/utils'
import type { buildOutcomeSchema } from '../outcomeSchema'
import type { LearningResponse } from './types'

const explanationProperty = {
    explanation: { type: 'string', description: 'Why this verdict fits the current call.' },
} as const satisfies Record<string, JSONSchema>

const learnedExpressionsSchema = {
    type: 'object',
    description: 'CEL expressions that let later calls failing the same way get this outcome without an investigation.',
    properties: {
        matcher: { type: 'string', description: 'CEL bool expression that is true for calls failing the same way as this one, and false otherwise.' },
        builder: { type: 'string', description: 'CEL expression that evaluates to this outcome, without its explanation, for any call the matcher accepts.' },
    },
    required: ['matcher', 'builder'],
    additionalProperties: false,
} as const satisfies JSONSchema
export type LearnedExpressions = FromSchema<typeof learnedExpressionsSchema>

/**
 * Adds the `memory` property a learning turn answers with next to its outcome: CEL expressions, or `null` when this
 * failure shouldn't be reused (it depends on time, external state or chance).
 */
export function withLearnedExpressions (outcomeSchema: ReturnType<typeof buildOutcomeSchema>) {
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

/** Validates a learning turn's response against {@link withLearnedExpressions} applied to the outcome envelope. */
export function parseLearningResponse (response: unknown, learningEnvelopeSchema: Schema): LearningResponse {
    // Ajv checked the shape, and the envelope's outcome variants are InvestigationOutcome's.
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
                    description: 'This call fails the same way, but the builder must change to produce its correct outcome.',
                    properties: {
                        type: { enum: ['adjustBuilder'] },
                        ...explanationProperty,
                        builder: { type: 'string', description: 'Replacement builder; it must produce the correct outcome for this call and for the first remembered call.' },
                    },
                    required: ['type', 'explanation', 'builder'],
                    additionalProperties: false,
                },
                {
                    type: 'object',
                    description: 'This call fails differently, so the memory must stop matching calls like it.',
                    properties: {
                        type: { enum: ['exclude'] },
                        ...explanationProperty,
                        exclusion: { type: 'string', description: 'CEL bool expression that is true for this call and false for the first remembered call; the memory then only matches calls its matcher accepts and no exclusion does.' },
                    },
                    required: ['type', 'explanation', 'exclusion'],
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
