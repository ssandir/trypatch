import { TrypatchConfigError } from '../errors'
import { trypatch } from '../trypatch'
import type { DeployContext } from '../types'

describe('deployContext validation', () => {
    function decorate (deployContext: DeployContext): void {
        trypatch({ deployContext, customInvestigation: { investigate: () => Promise.resolve(undefined) } })
    }

    it('should accept a repository URL and a commit', () => {
        expect(() => decorate({ repository: 'https://github.com/acme/api', commit: '3f2a9c1' })).not.toThrow()
    })

    it.each([
        ['a repository that is not a URL', { repository: 'acme/api' }],
        ['credentials in the repository URL', { repository: 'https://token@github.com/acme/api' }],
        ['an empty commit', { commit: ' ' }],
    ])('should throw when the decorator is applied with %s', (_case, deployContext: DeployContext) => {
        expect(() => decorate(deployContext)).toThrow(TrypatchConfigError)
    })
})
