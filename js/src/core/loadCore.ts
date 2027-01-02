import { brotliDecompressSync } from 'node:zlib'
import { compressedCore } from './generated/compressedCore'
import { DecoratedFunction, initSync } from './generated/core'

let isLoaded = false

/**
 * The Rust core. It's part of the JavaScript file, because bundlers leave out a separate WebAssembly file, and it loads
 * on first use, because `sideEffects: false` lets them drop code that runs on import.
 */
export function loadCore (): { DecoratedFunction: typeof DecoratedFunction } {
    if (!isLoaded) {
        initSync({ module: brotliDecompressSync(Buffer.from(compressedCore, 'base64')) })
        isLoaded = true
    }
    return { DecoratedFunction }
}
