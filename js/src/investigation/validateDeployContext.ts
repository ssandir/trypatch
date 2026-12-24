import { TrypatchConfigError } from '../errors'
import type { DeployContext } from '../types'

export function validateDeployContext (deployContext: DeployContext | undefined): void {
    if (deployContext?.repository !== undefined) {
        validateRepositoryUrl(deployContext.repository)
    }
    // An empty value usually means a build variable was defined without a value, and would tell the AI nothing.
    if (deployContext?.commit !== undefined && (typeof deployContext.commit !== 'string' || deployContext.commit.trim() === '')) {
        throw new TrypatchConfigError('deployContext.commit must be a non-empty string')
    }
}

function validateRepositoryUrl (repository: string): void {
    let parsed: URL
    try {
        parsed = new URL(repository)
    } catch {
        throw new TrypatchConfigError('deployContext.repository must be a URL, e.g. https://github.com/acme/api')
    }

    if (parsed.username || parsed.password) {
        throw new TrypatchConfigError('deployContext.repository must not contain credentials, since it is sent to the AI provider')
    }
}
