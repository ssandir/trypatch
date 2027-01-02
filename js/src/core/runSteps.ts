import { setTimeout as sleep } from 'node:timers/promises'
import type { InvestigationMemoryStore } from '../investigation/aiInvestigation/memory'
import { parseOutcomePayload, type InvestigationOutcome } from '../investigation/aiInvestigation/outcomeSchema'
import { resolveOutcome } from '../investigation/aiInvestigation/resolveOutcome'
import type { Logger } from '../logger'
import type { Schema, SchemaInfer } from '../schema/types'
import type { AiInvestigationOptions, ResolvedOutcome } from '../types'
import type { Investigation } from './generated/core'
import { LimiterSlot } from './limiterSlot'
import { readMemory, writeMemory } from './memoryStorage'
import { sendHttpRequest } from './sendHttpRequest'
import type { ToolRunner } from './toolRunner'
import type { Step } from './types'

/** Resolves with the applied outcome, and rejects when the investigation ends without one or `signal` aborts. */
export async function runSteps<S extends Schema, C> (
    investigation: Investigation,
    { options, toolRunner, memoryStore, logger, signal }: {
        options: AiInvestigationOptions<S, C>
        toolRunner: ToolRunner<C>
        memoryStore: InvestigationMemoryStore
        logger: Logger | undefined
        signal: AbortSignal | undefined
    },
): Promise<ResolvedOutcome<SchemaInfer<S>>> {
    const { resultSchema, customErrors, resultTools, toolContext } = options
    const limiterSlot = new LimiterSlot(options.limiter)
    let resolvedOutcome: ResolvedOutcome<SchemaInfer<S>> | undefined
    try {
        let step = nextStep(investigation)
        while (step.type !== 'finished') {
            signal?.throwIfAborted()
            let reply: unknown = null
            switch (step.type) {
                case 'sendHttpRequest':
                    reply = await sendHttpRequest(step, options.investigationProvider.fetch ?? fetch, signal)
                    break
                case 'wait':
                    await sleep(step.milliseconds, undefined, { signal })
                    break
                case 'acquireLimiterSlot':
                    await limiterSlot.acquire(signal)
                    break
                case 'releaseLimiterSlot':
                    await limiterSlot.release()
                    break
                case 'connectMcpServers':
                    reply = await toolRunner.connectMcpServers()
                    break
                case 'runTools':
                    reply = await toolRunner.runAll(step.calls)
                    break
                case 'readMemory':
                    reply = await readMemory(memoryStore, step.key, signal)
                    break
                case 'writeMemory':
                    reply = await writeMemory(memoryStore, step, signal)
                    break
                case 'checkOutcome':
                    reply = describePayloadProblem(step.outcome, options)
                    break
                case 'log':
                    logger?.[step.level](step.message)
                    break
                case 'applyOutcome':
                    resolvedOutcome = await resolveOutcome(step, { resultSchema, customErrors, resultTools, toolContext, signal })
                    if (step.outcome.type === 'resultTool' && resolvedOutcome.type === 'error') {
                        reply = String(resolvedOutcome.error)
                    }
                    break
                case 'failed':
                    throw new Error(step.message)
                default:
                    throwUnknownStep(step)
            }
            step = nextStep(investigation, reply)
        }
    } finally {
        await limiterSlot.release()
    }
    if (resolvedOutcome === undefined) {
        throw new Error('The investigation finished without an outcome')
    }
    return resolvedOutcome
}

function nextStep (investigation: Investigation, reply?: unknown): Step {
    const replyJson = reply === undefined ? undefined : JSON.stringify(reply)
    // A cast, because checking our own core's JSON would only repeat what its Rust types guarantee.
    return JSON.parse(investigation.nextStep(replyJson)) as Step
}

/** `null` when the payload fits the consumer's schemas. */
function describePayloadProblem<S extends Schema, C> (outcome: InvestigationOutcome, { resultSchema, customErrors, resultTools }: AiInvestigationOptions<S, C>): string | null {
    try {
        parseOutcomePayload(outcome, { resultSchema, customErrors, resultTools })
        return null
    } catch (error) {
        return String(error)
    }
}

function throwUnknownStep ({ type }: { type: string }): never {
    throw new Error(`The core asked for an unknown step: ${type}`)
}
