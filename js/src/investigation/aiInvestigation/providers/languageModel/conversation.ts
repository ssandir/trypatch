import { generateText, isLoopFinished, jsonSchema, Output, stepCountIs, type FinishReason, type JSONSchema7, type LanguageModel, type ModelMessage, type ToolSet } from 'ai'
import type { Vault } from 'flare-redact'
import type { JSONSchema } from 'json-schema-to-ts'
import { outcomeSchemaPrompt } from '../../outcomeSchema'
import { redactInvestigationText, restoreInvestigationResponse } from '../../redact/flareRedact'
import { createLanguageModel } from './createLanguageModel'
import type { InvestigationProviderConfig } from '../types'
import type { LanguageModelConversationOptions } from './types'

// Without `supportsStructuredOutputs`, the OpenAI-compatible provider drops the schema and only asks for JSON.
function enforcesOutputSchema (config: InvestigationProviderConfig): boolean {
    return config.provider !== 'openai-compatible' || config.supportsStructuredOutputs === true
}

/** A model conversation whose turns share history, tools and the redaction vault. */
export class LanguageModelConversation {
    private readonly messages: ModelMessage[] = []

    private constructor (
        private readonly config: InvestigationProviderConfig,
        private readonly model: LanguageModel,
        private readonly redactedSystemPrompt: string,
        /** `undefined` when there are no tools, so none are offered to the model. */
        private readonly tools: ToolSet | undefined,
        private readonly vault: Vault | undefined,
        private readonly signal: AbortSignal | undefined,
    ) {}

    static async open (
        config: InvestigationProviderConfig,
        systemPrompt: string,
        options: LanguageModelConversationOptions,
    ): Promise<LanguageModelConversation> {
        const model = createLanguageModel(config)
        const tools = await options.toolset.connectToolsForModel(options.vault)
        return new LanguageModelConversation(config, model, redactInvestigationText(systemPrompt, options.vault), tools, options.vault, options.signal)
    }

    /** Sends one turn after the earlier ones and resolves with its restored, not yet validated response. */
    async send (userPrompt: string, outcomeSchema: JSONSchema): Promise<unknown> {
        const userMessage = this.buildUserMessage(userPrompt, outcomeSchema)
        const result = await generateText(this.buildGenerateTextOptions([...this.messages, userMessage], outcomeSchema))
        this.throwIfNoOutcomeReached(result.finishReason)
        this.messages.push(userMessage, ...result.responseMessages)
        return restoreInvestigationResponse(result.output, this.vault)
    }

    private buildUserMessage (userPrompt: string, outcomeSchema: JSONSchema): ModelMessage {
        const redactedPrompt = redactInvestigationText(userPrompt, this.vault)
        return {
            role: 'user',
            content: enforcesOutputSchema(this.config) ? redactedPrompt : `${redactedPrompt}\n\n${outcomeSchemaPrompt(outcomeSchema)}`,
        }
    }

    private buildGenerateTextOptions (messages: ModelMessage[], outcomeSchema: JSONSchema) {
        const { maxToolIterations, maxTokens } = this.config
        return {
            model: this.model,
            system: this.redactedSystemPrompt,
            messages,
            ...this.tools ? { tools: this.tools } : {},
            // json-schema-to-ts also allows boolean schemas and readonly arrays; ours is always a plain object.
            output: Output.object({ schema: jsonSchema(outcomeSchema as JSONSchema7) }),
            // Producing the structured output is a step of its own on top of the tool rounds. Without a cap the
            // loop still ends once the model returns its outcome; generateText's own default would allow no tool rounds.
            stopWhen: maxToolIterations === undefined ? isLoopFinished() : stepCountIs(maxToolIterations + 1),
            ...this.signal ? { abortSignal: this.signal } : {},
            ...maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {},
            providerOptions: {
                openai: { strictJsonSchema: true },
            },
        }
    }

    private throwIfNoOutcomeReached (finishReason: FinishReason): void {
        if (finishReason === 'tool-calls') {
            throw new Error(`Investigation did not reach an outcome within ${this.config.maxToolIterations} tool iterations`)
        }
    }
}
