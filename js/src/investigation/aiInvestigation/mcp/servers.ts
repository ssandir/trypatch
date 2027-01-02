import { TrypatchConfigError } from '../../../errors'
import type { McpServerConfig } from './types'

/** Throws {@link TrypatchConfigError} for a URL that can't be used. The core checks the names. */
export function validateMcpServerUrls (servers: McpServerConfig[] | undefined): void {
    for (const server of servers ?? []) {
        if (server.type !== 'stdio') {
            validateServerUrl(server.name, server.url)
        }
    }
}

function validateServerUrl (name: string, url: string): void {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        throw new TrypatchConfigError(`MCP server "${name}" has an invalid url`)
    }

    if (parsed.username || parsed.password) {
        throw new TrypatchConfigError(`MCP server "${name}": pass credentials through headers, not the url`)
    }
}
