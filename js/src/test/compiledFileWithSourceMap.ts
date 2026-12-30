import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import ts from 'typescript'

const ORIGINAL_SOURCE = 'export function getProduct (id: string): string {\n    throw new Error(id)\n}\n'

/** Where `throw new Error(id)` is in the compiled file, and in the original source. */
export const THROW_LOCATION = { compiled: '5:11', original: '2:11' }

/**
 * Compiles a function that throws to `compiledFile`, with a source map whose only source is `mapSource`.
 * `fileWithoutComment` writes the map next to the file without the `sourceMappingURL` comment, as bundlers' hidden maps do,
 * and `indexed` wraps the map in the `sections` format.
 */
export async function writeCompiledFileWithSourceMap (
    compiledFile: string,
    options: { mapSource: string, sourceMap: 'file' | 'inline' | 'fileWithoutComment', sourceRoot?: string, indexed?: boolean },
): Promise<void> {
    const compiled = ts.transpileModule(ORIGINAL_SOURCE, {
        compilerOptions: { sourceMap: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    // TypeScript's own sourceMapText is always a JSON object.
    const tscMap = JSON.parse(compiled.sourceMapText ?? '{}') as Record<string, unknown>
    const map = {
        ...tscMap,
        sources: [options.mapSource],
        sourceRoot: options.sourceRoot ?? '',
    }
    const mapJson = JSON.stringify(options.indexed ? { version: 3, sections: [{ offset: { line: 0, column: 0 }, map }] } : map)
    const codeWithoutComment = compiled.outputText.replace(/\/\/# sourceMappingURL=.*$/m, '')

    await mkdir(path.dirname(compiledFile), { recursive: true })
    if (options.sourceMap === 'inline') {
        await writeFile(compiledFile, `${codeWithoutComment}//# sourceMappingURL=data:application/json;base64,${Buffer.from(mapJson).toString('base64')}\n`)
        return
    }
    const comment = options.sourceMap === 'file' ? `//# sourceMappingURL=${path.basename(compiledFile)}.map\n` : ''
    await writeFile(compiledFile, `${codeWithoutComment}${comment}`)
    await writeFile(`${compiledFile}.map`, mapJson)
}
