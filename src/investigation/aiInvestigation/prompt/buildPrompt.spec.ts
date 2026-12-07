import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { THROW_LOCATION, writeCompiledFileWithSourceMap } from '../../../test/compiledFileWithSourceMap'
import type { InvestigationContext } from '../../../types'
import { buildInvestigationPrompt } from './buildPrompt'

describe('buildInvestigationPrompt', () => {
    const ctx: InvestigationContext = {
        error: new Error('boom'),
        methodName: 'charge',
        methodSource: 'charge(cardId) { return this.gateway.charge(cardId) }',
        args: ['card-1'],
        methodMetadata: { static: false, private: false },
        timing: { startedAt: new Date('2026-10-09T08:15:00.000Z'), durationMs: 30_012 },
    }
    const SOURCE_MAP_NOTE = 'is its original source location as the compiled file\'s source map names it'

    it('should include method and error details but not the outcome schema in the default prompt', async () => {
        const prompts = await buildInvestigationPrompt(ctx, ctx.args, {})
        expect(prompts.userPrompt).toContain('Method: charge')
        expect(prompts.userPrompt).toContain('boom')
        expect(prompts.userPrompt).not.toContain('Return JSON matching this schema')
    })

    it('should include class name and method metadata in the default prompt', async () => {
        const prompts = await buildInvestigationPrompt({
            ...ctx,
            methodMetadata: { className: 'BillingService', static: true, private: true },
        }, ctx.args, {})
        expect(prompts.userPrompt).toContain('Method: BillingService.charge')
        expect(prompts.userPrompt).toContain('Method metadata: {"className":"BillingService","static":true,"private":true}')
    })

    it('should include when the call started and how long it ran', async () => {
        expect((await buildInvestigationPrompt(ctx, ctx.args, {})).userPrompt)
            .toContain('Call started at 2026-10-09T08:15:00.000Z and failed after 30012 ms')
    })

    it('should include the deploy context only when set', async () => {
        expect((await buildInvestigationPrompt(ctx, ctx.args, {})).userPrompt).not.toContain('Deployed commit')

        const { userPrompt } = await buildInvestigationPrompt({
            ...ctx,
            deployContext: { repository: 'https://github.com/acme/api', commit: '3f2a9c1' },
        }, ctx.args, {})
        expect(userPrompt).toContain('Repository: https://github.com/acme/api')
        expect(userPrompt).toContain('Deployed commit: 3f2a9c1')
    })

    it('should show source map locations in stack frames, and explain them only when a frame has one', async () => {
        const appDirectory = await mkdtemp(path.join(tmpdir(), 'trypatch-prompt-'))
        try {
            const compiledFile = path.join(appDirectory, 'client.js')
            await writeCompiledFileWithSourceMap(compiledFile, { mapSource: '../src/client.ts', sourceMap: 'file' })
            const error = Object.assign(new Error('boom'), { stack: `Error: boom\n    at getProduct (${compiledFile}:${THROW_LOCATION.compiled})` })

            const { userPrompt } = await buildInvestigationPrompt({ ...ctx, error }, ctx.args, {})

            expect(userPrompt).toContain(`[source map: ../src/client.ts:${THROW_LOCATION.original}]`)
            expect(userPrompt).toContain(SOURCE_MAP_NOTE)
            expect((await buildInvestigationPrompt(ctx, ctx.args, {})).userPrompt).not.toContain(SOURCE_MAP_NOTE)
        } finally {
            await rm(appDirectory, { recursive: true, force: true })
        }
    })

    it('should pass sanitized args to a custom prompt function', async () => {
        const prompt = jest.fn((promptCtx: InvestigationContext) => `args: ${String(promptCtx.args)}`)

        const prompts = await buildInvestigationPrompt(ctx, ['card-****'], { prompt })

        expect(prompts.userPrompt).toBe('args: card-****')
        expect(prompt).toHaveBeenCalledWith({ ...ctx, args: ['card-****'] })
    })

    it('should leave the method source out of the default prompt unless allowMethodSource is set', async () => {
        expect((await buildInvestigationPrompt(ctx, ctx.args, {})).userPrompt)
            .not.toContain(ctx.methodSource)
        expect((await buildInvestigationPrompt(ctx, ctx.args, { allowMethodSource: true })).userPrompt)
            .toContain(`Method source (as loaded at runtime, so it may be compiled or minified):\n${ctx.methodSource}`)
    })
})
