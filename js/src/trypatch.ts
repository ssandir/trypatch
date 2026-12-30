import { TrypatchFatalError } from './errors'
import { validateAiInvestigationOptions } from './investigation/aiInvestigation/options/validateOptions'
import { runInvestigation } from './investigation/runInvestigation'
import { validateDeployContext } from './investigation/validateDeployContext'
import { InvestigationMemory } from './investigation/aiInvestigation/memory'
import { Logger } from './logger'
import type { Schema } from './schema/types'
import type {
    AnyMethod,
    AnyMethodContext,
    FunctionWrapper,
    LegacyMethodDecorator,
    MethodDescriptor,
    Stage3MethodDecorator,
    TrypatchOptions,
} from './types'

/**
 * Investigates a failed call (with an AI provider or your own handler) and returns the value it recovers in place
 * of the error, or rejects with the original error when nothing is recovered. Decorate a method (TC39 stage-3 or
 * legacy `experimentalDecorators`) or call the result with a plain function; either must return a `Promise`.
 * @group Decorator
 */
export function trypatch<
    ResultSchema extends Schema,
    ToolContext = unknown,
> (options: TrypatchOptions<ResultSchema, ToolContext>): LegacyMethodDecorator & Stage3MethodDecorator<ResultSchema> & FunctionWrapper<ResultSchema> {
    const logger = new Logger(options.logging)
    validateDeployContext(options.deployContext)
    if ('aiInvestigation' in options) {
        validateAiInvestigationOptions(options.aiInvestigation)
    }

    // The two decorator dialects and a plain function call pass different argument shapes, so we detect which at runtime.
    // The return type intersects all three so `tsc` accepts each, under either `experimentalDecorators` setting.
    return ((...args: unknown[]): unknown => {
        const [first, second, third] = args

        if (args.length === 3 && (typeof second === 'string' || typeof second === 'symbol')) {
            return applyLegacyDecorator(options, logger, first as object, second, third as PropertyDescriptor)
        }

        if (args.length === 2 && isStage3MethodContext(second)) {
            return applyStage3Decorator(options, logger, first as AnyMethod, second)
        }

        if (args.length === 1 && isPlainFunction(first)) {
            return wrapPlainFunction(options, logger, first)
        }

        throw new TrypatchFatalError('trypatch can only wrap functions and methods')
    }) as LegacyMethodDecorator & Stage3MethodDecorator<ResultSchema> & FunctionWrapper<ResultSchema>
}

function isStage3MethodContext (value: unknown): value is AnyMethodContext {
    return typeof value === 'object' && value !== null && 'kind' in value
}

function isPlainFunction (value: unknown): value is AnyMethod {
    // Legacy class decorators also pass one argument, the class. Only a class has a `prototype` that can't be reassigned.
    return typeof value === 'function' && Object.getOwnPropertyDescriptor(value, 'prototype')?.writable !== false
}

function applyStage3Decorator<S extends Schema, C> (
    options: TrypatchOptions<S, C>,
    logger: Logger,
    originalMethod: AnyMethod,
    context: AnyMethodContext,
): AnyMethod {
    if (context.kind !== 'method') {
        throw new TrypatchFatalError('trypatch can only wrap functions and methods')
    }

    const methodDescriptor = {
        dialect: 'stage3',
        name: context.name,
        method: originalMethod,
        static: context.static,
        private: context.private,
        context,
    } as const satisfies MethodDescriptor

    return wrapMethod(originalMethod, options, logger, methodDescriptor)
}

function applyLegacyDecorator<S extends Schema, C> (
    options: TrypatchOptions<S, C>,
    logger: Logger,
    target: object,
    propertyKey: string | symbol,
    descriptor: PropertyDescriptor,
): PropertyDescriptor {
    const originalMethod = descriptor.value as unknown
    if (typeof originalMethod !== 'function') {
        throw new TrypatchFatalError('trypatch can only wrap functions and methods')
    }

    const methodDescriptor = {
        dialect: 'legacy',
        name: propertyKey,
        method: originalMethod as AnyMethod,
        static: typeof target === 'function',
        private: false,
        target,
        descriptor,
    } as const satisfies MethodDescriptor

    return {
        ...descriptor,
        value: wrapMethod(methodDescriptor.method, options, logger, methodDescriptor),
    }
}

function wrapPlainFunction<S extends Schema, C> (
    options: TrypatchOptions<S, C>,
    logger: Logger,
    originalFunction: AnyMethod,
): AnyMethod {
    const methodDescriptor = {
        dialect: 'plainFunction',
        name: originalFunction.name || '(anonymous)',
        method: originalFunction,
        static: false,
        private: false,
    } as const satisfies MethodDescriptor

    return wrapMethod(originalFunction, options, logger, methodDescriptor)
}

function wrapMethod<S extends Schema, C> (
    originalMethod: AnyMethod,
    options: TrypatchOptions<S, C>,
    logger: Logger,
    methodDescriptor: MethodDescriptor,
): AnyMethod {
    const memoryOptions = options.aiInvestigation?.memory
    const memory = memoryOptions ? new InvestigationMemory(memoryOptions, logger) : undefined

    // An async function rather than a promise chain, so the method body runs at call time like an undecorated method.
    return async function trypatchedMethod (this: unknown, ...args: unknown[]): Promise<unknown> {
        const startedAt = new Date()
        // Monotonic, unlike Date, so a clock adjustment mid-call can't skew the duration.
        const start = performance.now()

        try {
            return await originalMethod.apply(this, args)
        } catch (error) {
            return await runInvestigation(
                error,
                options,
                logger,
                methodDescriptor,
                this,
                args,
                { startedAt, durationMs: Math.round(performance.now() - start) },
                memory,
            )
        }
    }
}
