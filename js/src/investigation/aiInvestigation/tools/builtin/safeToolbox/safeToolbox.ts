import type { InvestigationTool } from '../../../../../types'
import { decodeTool, encodeTool } from './encoding'
import { createReadCallContextTool } from './readCallContext'
import type { SanitizedFailedCall } from './types'
import { waitTool } from './wait'

export function createSafeToolbox (sanitizedFailedCall: SanitizedFailedCall): InvestigationTool[] {
    return [waitTool, createReadCallContextTool(sanitizedFailedCall), decodeTool, encodeTool]
}
