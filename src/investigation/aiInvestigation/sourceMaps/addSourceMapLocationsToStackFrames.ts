import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Logger } from '../../../logger'
import { findOriginalLocation } from './findOriginalLocation'

// Matches `at fn (/app/dist/x.js:5:11)` and `at /app/dist/x.js:5:11`; ES modules print the file as a file:// URL,
// and util.inspect ends an error's last frame with ` {` when the error has own properties.
const STACK_FRAME_LINE = /^(?<frame>\s*at (?:.* \()?(?<file>.+):(?<line>\d+):(?<column>\d+)\)?)(?<openingBrace> \{)?$/
const COMPILED_FILE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])

/**
 * Appends `[source map: <source>:<line>:<column>]` to each stack frame in `formattedError` whose file has a source map,
 * where `<source>` is the map's entry as written. Logs one warning naming every file whose source map exists but can't be used.
 */
export async function addSourceMapLocationsToStackFrames (formattedError: string, logger?: Logger): Promise<string> {
    const annotatedLines = await Promise.all(formattedError.split('\n').map(async line => await addSourceMapLocationToStackFrame(line)))

    const sourceMapErrorsByFile = new Map<string, unknown>()
    for (const { sourceMapError } of annotatedLines) {
        if (sourceMapError !== undefined) {
            sourceMapErrorsByFile.set(sourceMapError.file, sourceMapError.error)
        }
    }
    if (sourceMapErrorsByFile.size > 0) {
        logger?.warn(
            `Source maps of ${[...sourceMapErrorsByFile.keys()].join(', ')} could not be used, so the investigation prompt shows their stack frames without source locations`,
            [...sourceMapErrorsByFile.values()],
        )
    }
    return annotatedLines.map(({ line }) => line).join('\n')
}

type AnnotatedStackLine = { line: string, sourceMapError?: { file: string, error: unknown } }

async function addSourceMapLocationToStackFrame (line: string): Promise<AnnotatedStackLine> {
    const frame = STACK_FRAME_LINE.exec(line)?.groups
    if (frame?.frame === undefined || frame.file === undefined) {
        return { line }
    }

    try {
        const compiledFile = frame.file.startsWith('file://') ? fileURLToPath(frame.file) : frame.file
        if (!isCompiledAppFile(compiledFile)) {
            return { line }
        }
        const original = await findOriginalLocation(compiledFile, Number(frame.line), Number(frame.column))
        if (original === undefined) {
            return { line }
        }
        return { line: `${frame.frame} [source map: ${original.source}:${original.line}:${original.column}]${frame.openingBrace ?? ''}` }
    } catch (thrown) {
        // A frame without a usable source map still helps as V8 printed it, so mapping never fails the investigation.
        return { line, sourceMapError: { file: frame.file, error: thrown } }
    }
}

// Dependencies' frames are skipped since their maps rarely ship and the model doesn't read their source.
function isCompiledAppFile (file: string): boolean {
    return path.isAbsolute(file)
        && COMPILED_FILE_EXTENSIONS.has(path.extname(file))
        && !file.split(/[\\/]/).includes('node_modules')
}
