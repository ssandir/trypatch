import { brotliDecompressSync } from 'node:zlib'
import { compressedCore } from './generated/compressedCore.cjs'
import { DecoratedFunction, initSync } from './generated/core'

let isLoaded = false

/**
 * The Rust core. It comes as text in a JavaScript file, because bundlers leave out a separate WebAssembly file, and it
 * loads on first use, because `sideEffects: false` lets them drop code that runs on import.
 */
export function loadCore (): { DecoratedFunction: typeof DecoratedFunction } {
    if (!isLoaded) {
        initSync({ module: brotliDecompressSync(Buffer.from(compressedCore, 'base64')) })
        isLoaded = true
    }
    return { DecoratedFunction }
}
