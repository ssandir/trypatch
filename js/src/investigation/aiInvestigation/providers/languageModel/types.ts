import type { ToolSet } from 'ai'
import type { Vault } from 'flare-redact'
import type { Logger } from '../../../../logger'
import type { McpServerConfig } from '../../mcp/types'
import type { InvestigationTool } from '../../../../types'
import type { InvestigationToolset } from './investigationToolset'

export type InvestigationToolsetOptions<C = unknown> = {
    investigationTools?: InvestigationTool<C>[] | undefined
    toolContext?: C | undefined
    mcpServers?: McpServerConfig[] | undefined
    logger?: Logger | undefined
    signal?: AbortSignal | undefined
}

export type LanguageModelConversationOptions = {
    /** Only `connectToolsForModel`, so conversations don't depend on the toolset's tool context type. */
    toolset: Pick<InvestigationToolset, 'connectToolsForModel'>
    vault?: Vault | undefined
    signal?: AbortSignal | undefined
}

export type McpConnection = {
    tools: ToolSet
    close: () => Promise<void>
}
