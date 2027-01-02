import { convertToCelValue } from '../../../core/convertToCelValue'
import type { InvestigationContext } from '../../../types'
import type { CelCallVariables } from './types'

/** The call's variables, with the error and the sanitized args converted by {@link convertToCelValue}. */
export function buildCelCallVariables (ctx: InvestigationContext, sanitizedArgs: unknown[]): CelCallVariables {
    return {
        error: convertToCelValue(ctx.error),
        args: sanitizedArgs.map(convertToCelValue),
        methodName: ctx.methodName,
        methodMetadata: ctx.methodMetadata,
        timing: ctx.timing,
    }
}
