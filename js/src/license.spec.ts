import { readFileSync } from 'node:fs'
import { join } from 'node:path'

describe('LICENSE', () => {
    // A copy, because npm leaves symlinks out of the package.
    it('should be the license of the repository', () => {
        const packageLicense = readFileSync(join(__dirname, '../LICENSE'), 'utf8')
        const repositoryLicense = readFileSync(join(__dirname, '../../LICENSE'), 'utf8')

        expect(packageLicense).toBe(repositoryLicense)
    })
})
