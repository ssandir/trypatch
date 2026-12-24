import type { CelCallVariables } from '../../cel'
import { defineTool } from '../tool'
import { TEST_CEL_EXPRESSION_TOOL_NAME } from './testCelExpression'
import { createInvestigationToolbox } from './investigationToolbox'
import { createSafeToolbox } from './safeToolbox'

describe('createInvestigationToolbox', () => {
    const sanitizedFailedCall = { error: new Error('boom'), args: [] }
    const safeToolboxNames = createSafeToolbox(sanitizedFailedCall).map(tool => tool.name)
    const celVariables: CelCallVariables = {
        error: { name: 'Error', message: 'boom' },
        args: [],
        methodName: 'getQuote',
        methodMetadata: { static: false, private: false },
        timing: { startedAt: new Date('2026-11-30T10:00:00Z'), durationMs: 40 },
    }

    const lookupTool = defineTool({
        name: 'lookup_order',
        description: 'Look up an order',
        execute: (): string => 'order',
    })

    function toolNames (options: Partial<Parameters<typeof createInvestigationToolbox>[0]>): string[] {
        return createInvestigationToolbox({ sanitizedFailedCall, celVariables: undefined, investigationTools: [lookupTool], allowSafeToolbox: undefined, ...options })
            .map(tool => tool.name)
    }

    it('puts the safe toolbox ahead of the investigation tools by default', () => {
        expect(toolNames({})).toEqual([...safeToolboxNames, 'lookup_order'])
        expect(toolNames({ investigationTools: undefined })).toEqual(safeToolboxNames)
    })

    it('leaves out the safe toolbox when it is not allowed', () => {
        expect(toolNames({ allowSafeToolbox: false })).toEqual(['lookup_order'])
    })

    it('adds test_cel_expression first when memory is on, whatever allowSafeToolbox says', () => {
        expect(toolNames({ celVariables, allowSafeToolbox: false })).toEqual([TEST_CEL_EXPRESSION_TOOL_NAME, 'lookup_order'])
    })
})
