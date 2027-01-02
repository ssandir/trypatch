import { readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import dts from 'vite-plugin-dts'
import { dependencies, peerDependencies } from './package.json'

// Bundling these would ship duplicate copies of what consumers already install, and
// a bundled zod would not be the instance the consumer's schemas were built with.
const externalPackages = [...Object.keys(dependencies), ...Object.keys(peerDependencies)]

/** Keeps the core out of the bundles, which would each contain it, and again in their source maps. */
function putCoreInOwnFile (): Plugin {
    const fileName = 'compressedCore.cjs'
    return {
        name: 'put-core-in-own-file',
        enforce: 'pre',
        resolveId: source => source.endsWith(`/generated/${fileName}`) ? { id: `./${fileName}`, external: true } : null,
        generateBundle () {
            this.emitFile({ type: 'asset', fileName, source: readFileSync(`src/core/generated/${fileName}`) })
        },
    }
}

export default defineConfig({
    build: {
        lib: {
            entry: 'src/index.ts',
            name: 'trypatch',
            formats: ['es', 'cjs'],
            fileName: (format) => {
                if (format === 'es') return 'index.js'
                if (format === 'cjs') return 'index.cjs'
                return 'index.js'
            },
        },
        rolldownOptions: {
            external: (id) => id.startsWith('node:')
                || externalPackages.some((name) => id === name || id.startsWith(`${name}/`)),
        },
        outDir: 'dist',
        sourcemap: true,
        minify: false,
    },
    plugins: [
        putCoreInOwnFile(),
        dts({
            include: ['src'],
            exclude: ['src/**/*.spec.ts', 'src/**/*.testTypes.ts', 'src/test'],
            // Bundled so node16 users don't hit extensionless imports; the .d.cts copy gives
            // require() users CommonJS types.
            outDirs: ['dist', { dir: 'dist', moduleFormat: 'cjs' }],
            entryRoot: 'src',
            bundleTypes: true,
        }),
    ],
})
