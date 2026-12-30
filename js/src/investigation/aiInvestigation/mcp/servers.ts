import { TrypatchConfigError } from '../../../errors'
import type { McpServerConfig } from './types'

const SERVER_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/

export function validateMcpServers (servers: McpServerConfig[] | undefined): void {
    const seen = new Set<string>()

    for (const server of servers ?? []) {
        if (!SERVER_NAME_PATTERN.test(server.name)) {
            throw new TrypatchConfigError(`MCP server name "${server.name}" may only contain letters, digits, "_" and "-"`)
        }

        if (seen.has(server.name)) {
            throw new TrypatchConfigError(`MCP server name "${server.name}" is used more than once`)
        }
        seen.add(server.name)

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
