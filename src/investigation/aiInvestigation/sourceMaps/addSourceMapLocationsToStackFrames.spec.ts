import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Logger } from '../../../logger'
import { THROW_LOCATION, writeCompiledFileWithSourceMap } from '../../../test/compiledFileWithSourceMap'
import { addSourceMapLocationsToStackFrames } from './addSourceMapLocationsToStackFrames'

describe('addSourceMapLocationsToStackFrames', () => {
    let appDirectory: string
    const loggerLike = { log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
    const logger = new Logger({ logger: loggerLike, verbosity: 'high' })

    beforeEach(async () => {
        appDirectory = await mkdtemp(path.join(tmpdir(), 'trypatch-source-maps-'))
        jest.clearAllMocks()
    })

    afterEach(async () => {
        await rm(appDirectory, { recursive: true, force: true })
    })

    it('should append the source map entry as written to each frame of a compiled file', async () => {
        const compiledFile = path.join(appDirectory, 'client.js')
        await writeCompiledFileWithSourceMap(compiledFile, { mapSource: '../src/client.ts', sourceMap: 'file' })

        const annotated = await addSourceMapLocationsToStackFrames([
            'Error: product-1',
            `    at getProduct (${compiledFile}:${THROW_LOCATION.compiled})`,
            `    at ${compiledFile}:${THROW_LOCATION.compiled}`,
            `    at getProduct (${compiledFile}:${THROW_LOCATION.compiled}) {`,
            '  status: 503',
            '}',
        ].join('\n'))

        expect(annotated).toBe([
            'Error: product-1',
            `    at getProduct (${compiledFile}:${THROW_LOCATION.compiled}) [source map: ../src/client.ts:${THROW_LOCATION.original}]`,
            `    at ${compiledFile}:${THROW_LOCATION.compiled} [source map: ../src/client.ts:${THROW_LOCATION.original}]`,
            `    at getProduct (${compiledFile}:${THROW_LOCATION.compiled}) [source map: ../src/client.ts:${THROW_LOCATION.original}] {`,
            '  status: 503',
            '}',
        ].join('\n'))
    })

    it.each([
        ['an inline source map', { mapSource: '../src/client.ts', sourceMap: 'inline' }, '../src/client.ts'],
        ['a source map file without a sourceMappingURL comment', { mapSource: '../src/client.ts', sourceMap: 'fileWithoutComment' }, '../src/client.ts'],
        ['a sourceRoot', { mapSource: 'client.ts', sourceMap: 'file', sourceRoot: '../src' }, '../src/client.ts'],
        ['an indexed source map', { mapSource: '../src/client.ts', sourceMap: 'file', indexed: true }, '../src/client.ts'],
        ['a bundler URL source', { mapSource: 'webpack://app/./src/client.ts', sourceMap: 'file', sourceRoot: '../src' }, 'webpack://app/./src/client.ts'],
    ] as const)('should read %s', async (_case, options, expectedSource) => {
        const compiledFile = path.join(appDirectory, 'client.js')
        await writeCompiledFileWithSourceMap(compiledFile, options)

        expect(await addSourceMapLocationsToStackFrames(`    at getProduct (${compiledFile}:${THROW_LOCATION.compiled})`))
            .toBe(`    at getProduct (${compiledFile}:${THROW_LOCATION.compiled}) [source map: ${expectedSource}:${THROW_LOCATION.original}]`)
    })

    it('should read the compiled file of an ES module frame from its file URL', async () => {
        const compiledFile = path.join(appDirectory, 'client.mjs')
        await writeCompiledFileWithSourceMap(compiledFile, { mapSource: '../src/client.ts', sourceMap: 'file' })
        const frame = `    at getProduct (${pathToFileURL(compiledFile).href}:${THROW_LOCATION.compiled})`

        expect(await addSourceMapLocationsToStackFrames(frame))
            .toBe(`${frame} [source map: ../src/client.ts:${THROW_LOCATION.original}]`)
    })

    it('should leave frames of files without a source map unchanged, without a warning', async () => {
        const dependencyFile = path.join(appDirectory, 'node_modules', 'sdk', 'client.js')
        await writeCompiledFileWithSourceMap(dependencyFile, { mapSource: '../src/client.ts', sourceMap: 'file' })
        const unmappedFile = path.join(appDirectory, 'plain.js')
        await writeCompiledFileWithSourceMap(unmappedFile, { mapSource: '../src/client.ts', sourceMap: 'fileWithoutComment' })
        await rm(`${unmappedFile}.map`)
        const stack = [
            'Error: product-1',
            `    at getProduct (${dependencyFile}:${THROW_LOCATION.compiled})`,
            `    at getProduct (${unmappedFile}:${THROW_LOCATION.compiled})`,
            `    at getProduct (${path.join(appDirectory, 'missing.js')}:${THROW_LOCATION.compiled})`,
            '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
        ].join('\n')

        expect(await addSourceMapLocationsToStackFrames(stack, logger)).toBe(stack)
        expect(loggerLike.warn).not.toHaveBeenCalled()
    })

    it('should leave frames of files whose source map is broken unchanged, with one warning naming each file', async () => {
        const missingMapFile = path.join(appDirectory, 'missing-map.js')
        await writeCompiledFileWithSourceMap(missingMapFile, { mapSource: '../src/client.ts', sourceMap: 'file' })
        await rm(`${missingMapFile}.map`)
        const invalidMapFile = path.join(appDirectory, 'invalid-map.js')
        await writeCompiledFileWithSourceMap(invalidMapFile, { mapSource: '../src/client.ts', sourceMap: 'file' })
        await writeFile(`${invalidMapFile}.map`, '{"version":3}')
        const stack = [
            'Error: product-1',
            `    at getProduct (${missingMapFile}:${THROW_LOCATION.compiled})`,
            `    at getProduct (${invalidMapFile}:${THROW_LOCATION.compiled})`,
            `    at retry (${missingMapFile}:${THROW_LOCATION.compiled})`,
        ].join('\n')

        expect(await addSourceMapLocationsToStackFrames(stack, logger)).toBe(stack)
        expect(loggerLike.warn).toHaveBeenCalledTimes(1)
        expect(loggerLike.warn).toHaveBeenCalledWith(
            `[ssandir/trypatch] Source maps of ${missingMapFile}, ${invalidMapFile} could not be used, so the investigation prompt shows their stack frames without source locations`,
            [expect.objectContaining({ code: 'ENOENT' }), expect.objectContaining({ message: expect.stringContaining('is not a source map') })],
        )
    })
})
