import type { JSONSchema } from 'json-schema-to-ts'
import type { InvestigationLimiterLike } from '../../limiter'
import type { InvestigationProviderConfig } from '../types'
import { LanguageModelConversation } from './conversation'
import type { LanguageModelInvestigationOptions } from './types'

/** Opens model conversations for one failed call; each holds a limiter slot for as long as it stays open. */
export class ConversationRunner<C> {
    constructor (
        private readonly config: InvestigationProviderConfig,
        private readonly systemPrompt: string,
        private readonly limiter: InvestigationLimiterLike | undefined,
        private readonly options: LanguageModelInvestigationOptions<C>,
    ) {}

    /** Runs `talk` in a new conversation, closed once `talk` settles. */
    async run<Result> (talk: (conversation: LanguageModelConversation) => Promise<Result>): Promise<Result> {
        // The limiter only holds a slot while the task it runs is pending, so the whole conversation goes inside it.
        return this.limiter
            ? await this.limiter.run(async () => {
                this.options.signal?.throwIfAborted()
                return await this.talkInNewConversation(talk)
            }, this.options.signal)
            : await this.talkInNewConversation(talk)
    }

    /** Sends one turn in its own conversation and resolves with its restored, not yet validated response. */
    async sendOneTurn (userPrompt: string, outcomeSchema: JSONSchema): Promise<unknown> {
        return await this.run(async conversation => await conversation.send(userPrompt, outcomeSchema))
    }

    private async talkInNewConversation<Result> (talk: (conversation: LanguageModelConversation) => Promise<Result>): Promise<Result> {
        const conversation = await LanguageModelConversation.open(this.config, this.systemPrompt, this.options)
        try {
            return await talk(conversation)
        } finally {
            await conversation.close()
        }
    }
}
