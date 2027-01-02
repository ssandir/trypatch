import { validateMcpServerUrls } from './servers'

describe('mcp servers', () => {
    describe('validateMcpServerUrls', () => {
        const grafana = { name: 'grafana', type: 'http', url: 'https://mcp.internal/grafana' } as const

        it('should accept servers with a valid url or none', () => {
            expect(() => validateMcpServerUrls(undefined)).not.toThrow()
            expect(() => validateMcpServerUrls([
                { ...grafana, allowedTools: ['query_logs'] },
                { name: 'db-2', type: 'stdio', command: 'npx' },
            ])).not.toThrow()
        })

        it('should reject invalid urls and urls with credentials', () => {
            expect(() => validateMcpServerUrls([{ ...grafana, url: 'not a url' }]))
                .toThrow('MCP server "grafana" has an invalid url')
            expect(() => validateMcpServerUrls([{ ...grafana, url: 'https://user:pass@mcp.internal' }]))
                .toThrow('pass credentials through headers')
        })
    })
})
