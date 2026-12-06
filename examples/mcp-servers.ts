import { trypatch } from '@ssandir/trypatch'
import { secrets } from './shared'

export class IncidentService {
    @trypatch({
        aiInvestigation: {
            investigationProvider: { provider: 'claude', apiKey: process.env.ANTHROPIC_API_KEY! },
            // #region mcp-servers
            mcpServers: [
                {
                    name: 'grafana',
                    type: 'http', // or 'sse'
                    url: 'https://mcp.internal/grafana',
                    headers: async () => ({ Authorization: `Bearer ${await secrets.get('grafana-token')}` }),
                    allowedTools: ['query_logs', 'get_dashboard'],
                },
                {
                    name: 'db',
                    type: 'stdio',
                    command: 'npx',
                    args: ['some-db-mcp'],
                    env: { DATABASE_URL: process.env.READONLY_DATABASE_URL! },
                },
            ],
            // #endregion mcp-servers
        },
    })
    async summarize (incidentId: string): Promise<string> {
        return await Promise.resolve(incidentId)
    }
}

export class ProductClient {
    @trypatch({
        // #region repository
        deployContext: {
            repository: 'https://github.com/acme/api',
            commit: process.env.GITHUB_SHA, // set at build time
        },
        aiInvestigation: {
            investigationProvider: { provider: 'claude', apiKey: process.env.ANTHROPIC_API_KEY! },
            mcpServers: [{
                name: 'github',
                type: 'http',
                url: 'https://api.githubcopilot.com/mcp/',
                headers: { Authorization: `Bearer ${process.env.GITHUB_READONLY_TOKEN!}` },
                allowedTools: ['get_file_contents', 'search_code'],
            }],
        },
        // #endregion repository
    })
    async getProduct (productId: string): Promise<string> {
        return await Promise.resolve(productId)
    }
}
