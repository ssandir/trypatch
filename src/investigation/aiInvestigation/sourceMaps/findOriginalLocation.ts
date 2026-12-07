import { readFile } from 'node:fs/promises'
import { SourceMap, type SourceMapPayload } from 'node:module'
import { pathToFileURL } from 'node:url'

/** `source` is the map's entry as written, with its `sourceRoot` in front. */
export type OriginalLocation = { source: string, line: number, column: number }

// Compiled files don't change while the process runs, so each is read once; the cap bounds memory when many bundles fail.
const MAX_CACHED_COMPILED_FILES = 50
const sourceMapsByCompiledFile = new Map<string, Promise<SourceMap | undefined>>()

const SOURCE_MAPPING_URL_COMMENT = /\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/gm
const ABSOLUTE_PATH_OR_URL = /^(?:\/|[a-z][a-z\d+.-]*:)/i

/**
 * Finds where a 1-based line and column of a compiled file come from, using the file's source map.
 * Resolves `undefined` when the file or its source map doesn't exist, or the map names no source there; rejects when a map exists but can't be used.
 */
export async function findOriginalLocation (compiledFile: string, line: number, column: number): Promise<OriginalLocation | undefined> {
    const sourceMap = await loadSourceMapOnce(compiledFile)
    if (sourceMap === undefined) {
        return undefined
    }
    const origin = sourceMap.findOrigin(line, column)
    if (!('fileName' in origin) || typeof origin.fileName !== 'string') {
        return undefined
    }
    return { source: prependSourceRoot(sourceMap.payload.sourceRoot, origin.fileName), line: origin.lineNumber, column: origin.columnNumber }
}

// Node's SourceMap reports sources without their sourceRoot. The entry stays unresolved, since on a server it would
// resolve against the deployed folders, which needn't match the repository's.
function prependSourceRoot (sourceRoot: string | undefined, source: string): string {
    if (!sourceRoot || ABSOLUTE_PATH_OR_URL.test(source)) {
        return source
    }
    return sourceRoot.endsWith('/') ? `${sourceRoot}${source}` : `${sourceRoot}/${source}`
}

async function loadSourceMapOnce (compiledFile: string): Promise<SourceMap | undefined> {
    let loading = sourceMapsByCompiledFile.get(compiledFile)
    if (loading === undefined) {
        loading = loadSourceMap(compiledFile)
        sourceMapsByCompiledFile.set(compiledFile, loading)
        const oldestCompiledFile = sourceMapsByCompiledFile.keys().next().value
        if (sourceMapsByCompiledFile.size > MAX_CACHED_COMPILED_FILES && oldestCompiledFile !== undefined) {
            sourceMapsByCompiledFile.delete(oldestCompiledFile)
        }
    }
    return await loading
}

async function loadSourceMap (compiledFile: string): Promise<SourceMap | undefined> {
    const compiledCode = await readFileUnlessMissing(compiledFile)
    if (compiledCode === undefined) {
        return undefined
    }

    const reference = [...compiledCode.matchAll(SOURCE_MAPPING_URL_COMMENT)].at(-1)?.[1]
    if (reference === undefined) {
        // Bundlers' "hidden" source maps leave out the comment but still write the map next to the file.
        const hiddenMapFile = `${compiledFile}.map`
        const hiddenMapJson = await readFileUnlessMissing(hiddenMapFile)
        return hiddenMapJson === undefined ? undefined : parseSourceMap(hiddenMapJson, hiddenMapFile)
    }

    const mapUrl = new URL(reference, pathToFileURL(compiledFile))
    if (mapUrl.protocol === 'data:') {
        return parseSourceMap(decodeDataUrl(mapUrl.href), compiledFile)
    }
    if (mapUrl.protocol === 'file:') {
        return parseSourceMap(await readFile(mapUrl, 'utf8'), mapUrl.href)
    }
    throw new Error(`Source map of ${compiledFile} is not a local file: ${mapUrl.href}`)
}

async function readFileUnlessMissing (file: string): Promise<string | undefined> {
    try {
        return await readFile(file, 'utf8')
    } catch (thrown) {
        // Checked without instanceof, since Node's fs errors come from another realm under test sandboxes like Jest's.
        if (typeof thrown === 'object' && thrown !== null && 'code' in thrown && thrown.code === 'ENOENT') {
            return undefined
        }
        throw thrown
    }
}

function parseSourceMap (mapJson: string, mapLocation: string): SourceMap {
    const payload: unknown = JSON.parse(mapJson)
    if (!isSourceMapPayload(payload)) {
        throw new Error(`The source map at ${mapLocation} is not a source map`)
    }
    return new SourceMap(payload)
}

// @types/node's SourceMapPayload leaves out indexed maps (`sections` instead of `mappings`), which Node's SourceMap reads too.
function isSourceMapPayload (value: unknown): value is SourceMapPayload {
    if (typeof value !== 'object' || value === null) {
        return false
    }
    const isIndexedMap = 'sections' in value && Array.isArray(value.sections)
    const isPlainMap = 'sources' in value && Array.isArray(value.sources) && 'mappings' in value && typeof value.mappings === 'string'
    return isIndexedMap || isPlainMap
}

function decodeDataUrl (dataUrl: string): string {
    const commaIndex = dataUrl.indexOf(',')
    const data = dataUrl.slice(commaIndex + 1)
    return dataUrl.slice(0, commaIndex).endsWith(';base64')
        ? Buffer.from(data, 'base64').toString('utf8')
        : decodeURIComponent(data)
}
