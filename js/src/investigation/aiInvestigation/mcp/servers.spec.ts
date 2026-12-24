import { TrypatchConfigError } from '../../../errors'
import { validateMcpServers } from './servers'

describe('mcp servers', () => {
    describe('validateMcpServers', () => {
        const grafana = { name: 'grafana', type: 'http', url: 'https://mcp.internal/grafana' } as const

        it('should accept valid servers and no servers', () => {
            expect(() => validateMcpServers(undefined)).not.toThrow()
            expect(() => validateMcpServers([
                { ...grafana, allowedTools: ['query_logs'] },
                { name: 'db-2', type: 'stdio', command: 'npx' },
            ])).not.toThrow()
        })

        it('should reject names that cannot be used as a tool prefix', () => {
            expect(() => validateMcpServers([{ ...grafana, name: 'my grafana' }]))
                .toThrow(TrypatchConfigError)
        })

        it('should reject duplicate names', () => {
            expect(() => validateMcpServers([grafana, grafana]))
                .toThrow('MCP server name "grafana" is used more than once')
        })

        it('should reject invalid urls and urls with credentials', () => {
            expect(() => validateMcpServers([{ ...grafana, url: 'not a url' }]))
                .toThrow('MCP server "grafana" has an invalid url')
            expect(() => validateMcpServers([{ ...grafana, url: 'https://user:pass@mcp.internal' }]))
                .toThrow('pass credentials through headers')
        })
    })
})
