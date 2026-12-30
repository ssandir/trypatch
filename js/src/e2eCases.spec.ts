import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const repositoryFolder = join(__dirname, '../..')

describe('e2e tests', () => {
    // They cost money, so CI doesn't run them. This makes a pull request fail when a case is only added in one language.
    it('should cover the shared cases and no others', () => {
        const cases = JSON.parse(readFileSync(join(repositoryFolder, 'spec/e2eCases.json'), 'utf8')) as { name: string }[]
        const testFiles = readdirSync(join(repositoryFolder, 'js/e2e')).filter(file => file.endsWith('.e2e.ts'))

        expect(testFiles.sort()).toEqual(cases.map(({ name }) => `${name}.e2e.ts`).sort())
    })
})
