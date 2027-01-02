// Compiles the core to WebAssembly and writes what src/core/loadCore.ts imports to src/core/generated/.
import { execFileSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import { brotliCompressSync } from 'node:zlib'

const jsFolder = fileURLToPath(new URL('..', import.meta.url))
const generatedFolder = `${jsFolder}/src/core/generated`

rmSync(generatedFolder, { recursive: true, force: true })
execFileSync('npx', [
    'wasm-pack', 'build', 'binding',
    // The only target whose code runs in both module formats and accepts the WebAssembly as bytes.
    '--target', 'web',
    '--profile', 'wasm',
    '--no-pack', '--no-gitignore',
    '--out-dir', generatedFolder,
    '--out-name', 'core',
    '--', '--locked',
], { cwd: jsFolder, stdio: 'inherit' })

const compressedCore = brotliCompressSync(readFileSync(`${generatedFolder}/core_bg.wasm`))
// CommonJS, because both module formats can load it, so the package needs only one copy.
writeFileSync(`${generatedFolder}/compressedCore.cjs`, `exports.compressedCore = '${compressedCore.toString('base64')}'\n`)
writeFileSync(`${generatedFolder}/compressedCore.d.cts`, 'export declare const compressedCore: string\n')
// Vite would put them in the package a second time.
rmSync(`${generatedFolder}/core_bg.wasm`)
rmSync(`${generatedFolder}/core_bg.wasm.d.ts`)
