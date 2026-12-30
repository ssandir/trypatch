import type { InvestigationTool } from '../../../../types'
import type { CelCallVariables } from '../../cel'
import { createSafeToolbox, type SanitizedFailedCall } from './safeToolbox'
import { createTestCelExpressionTool } from './testCelExpression'

/**
 * The tools the model may call while investigating: `test_cel_expression` when memory is on (`celVariables` set), the
 * safe toolbox unless `allowSafeToolbox` is `false`, then the consumer's own.
 */
export function createInvestigationToolbox<C> ({ sanitizedFailedCall, celVariables, investigationTools, allowSafeToolbox = true }: {
    sanitizedFailedCall: SanitizedFailedCall
    celVariables: CelCallVariables | undefined
    investigationTools: InvestigationTool<C>[] | undefined
    allowSafeToolbox: boolean | undefined
}): InvestigationTool<C>[] {
    return [
        ...celVariables ? [createTestCelExpressionTool(celVariables)] : [],
        ...allowSafeToolbox ? createSafeToolbox(sanitizedFailedCall) : [],
        ...investigationTools ?? [],
    ]
}
