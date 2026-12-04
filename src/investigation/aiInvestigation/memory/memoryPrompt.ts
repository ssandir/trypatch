import type { CelCallVariables } from '../cel'
import { formatForLLM } from '../prompt/formatForLLM'
import { TEST_CEL_EXPRESSION_TOOL_NAME, waitTool } from '../tools/builtin'
import type { FailedCall, MemoryEntry } from './entries'
import type { BuilderSource } from './memorySchema'
import type { BuiltOutcome } from './types'

const CEL_GUIDE = [
    'Memory expressions are CEL (cel.dev) over these variables:',
    '- `error`: the thrown error as data: `name`, `message`, its own properties such as `status` or `code`, and `cause`; no `stack`.',
    '- `args`: the call\'s arguments as shown above, so `args[0]` is the first one.',
    '- `methodName`, `methodMetadata` (`className`, `static`, `private`) and `timing` (`startedAt` timestamp, `durationMs`).',
    '- `steps`, in builders only: the results of earlier steps by name.',
    'Class instances, Maps and errors become maps of their own data properties; getters and methods are left out. Unreadable or circular values are `null`.',
    'Rules:',
    '- Numbers from the call and from steps are doubles: write `args[0].qty * 2.0`, not `* 2`. Comparisons such as `error.status == 429` work either way. Wrap a value in `int()` where a tool takes a whole number.',
    '- Check that a field exists with `"code" in error`; `has()` only works on a bound name, e.g. `cel.bind(order, args[0], has(order.coupon))`. Reading a missing field fails.',
    '- `matches()` takes JavaScript regular expression syntax without flags: write `[Tt]imeout`, not `(?i)timeout`.',
    '- Available: `&&`, `||`, `!`, `?:`, `in`, `size()`, `contains()`, `startsWith()`, `endsWith()`, `lowerAscii()`, `split()`, `trim()`, `int()`, `double()`, `string()`, `parseJson()` (JSON text to data, numbers as doubles), and the macros `exists`, `all`, `map`, `filter`. There are no loops or assignments.',
    '- A builder\'s `outcomeExpression` writes the outcome as a map with quoted keys, e.g. `{"type": "result", "result": {"price": args[0].qty * 2.0}}`.',
].join('\n')

export const retryAfterBuilderExample: BuilderSource = {
    steps: [
        { type: 'expression', name: 'delayMs', expression: 'int(error.retryAfterSeconds * 1000.0)' },
        { type: 'toolCall', name: 'waited', toolName: waitTool.name, inputExpression: '{"durationMs": steps.delayMs}' },
    ],
    outcomeExpression: '{"type": "resultTool", "toolName": "retry", "input": {}}',
}

const BUILDER_GUIDE = [
    'A builder is `steps` that run in order, then an `outcomeExpression` that builds the outcome from the call and the steps\' results. Decide where each part of the outcome comes from:',
    '- What you found that holds for every call the matcher accepts, e.g. a value you looked up that doesn\'t differ between calls: write it into the expression as a literal.',
    '- Values that differ between calls: compute them from `args` and `error`.',
    '- A tool step, only for what expressions can\'t do: an effect the outcome needs (waiting before a retry), a conversion CEL lacks (decoding), or a lookup whose answer depends on the call (reading a file at a path from `args`).',
    'Tool steps run on every reuse with nobody checking their results, so use as few as the outcome needs.',
    'Every step has a `name`, an identifier later expressions read its result by as `steps.<name>`. An `expression` step computes a value. A `toolCall` step calls one of your investigation tools by the name you call it with, with the map its `inputExpression` builds as input; its result is what the tool returns, as data. Result tools belong in the outcome, not in steps.',
    `For example, a rate limit whose error says how long to wait before retrying:\n${formatForLLM(retryAfterBuilderExample)}`,
].join('\n')

const CHECK_EXPRESSIONS_INSTRUCTION = `Check every expression with the ${TEST_CEL_EXPRESSION_TOOL_NAME} tool before answering; for one that reads \`steps\`, pass sample results of the earlier steps.`

function formatCall (celVariables: CelCallVariables): string {
    return formatForLLM({ error: celVariables.error, args: celVariables.args })
}

function formatFailedCall ({ call, failedAt, failure }: FailedCall): string {
    return `At ${failedAt.toISOString()}, result tool ${failure.toolName} failed with "${failure.message}" for this call: ${formatCall(call)}`
}

/** Appended to the investigation prompt when memory is on, asking for a matcher and builder next to the outcome. */
export function buildLearningInstructions (): string {
    return [
        'Other calls may fail the same way. Besides the outcome, write `memory`: a matcher that is true for calls failing the same way as this one, and a builder that produces the right outcome (without `explanation`) for any call the matcher accepts.',
        'Matching calls then get the builder\'s outcome without an investigation or you, so make the matcher as narrow as the cause: match on what identifies the failure.',
        BUILDER_GUIDE,
        'Set `memory` to `null` only when no builder can produce the right outcome for later calls, e.g. it depends on chance or on a judgment you would have to make again for each call.',
        CHECK_EXPRESSIONS_INSTRUCTION,
        CEL_GUIDE,
    ].join('\n\n')
}

/** Appended to the investigation prompt when a remembered entry matched this call but isn't trusted yet. */
export function buildConfirmationPrompt (entry: MemoryEntry, built: BuiltOutcome): string {
    return [
        'A remembered matcher accepted this call. Decide whether its builder\'s outcome is correct for it, instead of investigating from scratch.',
        `Matcher: ${entry.matcher.source}`,
        `Builder:\n${formatForLLM(entry.builder.source)}`,
        ...entry.builder.steps.length > 0 ? [`The builder's steps already ran for this call and returned:\n${formatForLLM(built.stepResults)}`] : [],
        `Builder outcome for this call:\n${formatForLLM(built.outcome)}`,
        `Remembered at ${entry.rememberedAt.toISOString()}, last matched a call at ${entry.lastMatchedAt.toISOString()}; ${entry.confirmations} investigation${entry.confirmations === 1 ? '' : 's'} agreed with it since it was learned, adjusted or its outcome last failed.`,
        `First remembered call, for which the builder is correct:\n${formatCall(entry.firstCall)}`,
        ...entry.nonMatchingCalls.length > 0 ? [`Calls the matcher must not match, numbered:\n${entry.nonMatchingCalls.map((nonMatchingCall, index) => `${index + 1}. ${formatCall(nonMatchingCall)}`).join('\n')}`] : [],
        ...entry.failedCalls.length > 0 ? [`Its outcome failed for these recent calls, oldest first. A failure may have been temporary: confirm only if the outcome is still correct for this call, otherwise adjust so it doesn't fail the same way.\n${entry.failedCalls.map(formatFailedCall).join('\n')}`] : [],
        'Answer `confirm` if the builder outcome is correct. Otherwise answer `adjust`: a new matcher that rejects this call if it fails differently, a new builder that produces its correct outcome if it fails the same way, or both; set the one you keep to `null`.',
        BUILDER_GUIDE,
        CHECK_EXPRESSIONS_INSTRUCTION,
        CEL_GUIDE,
    ].join('\n\n')
}

/** The turn after an adjustment that stopped matching this call: it still needs its own outcome, and a memory for errors like it. */
export function buildRelearnPrompt (): string {
    return `The adjustment is saved, and the memory no longer matches this call. Now investigate this call as a new failure and return its outcome.\n\n${buildLearningInstructions()}`
}

/** The one retry turn after a learned expression fails its check (it doesn't compile, or doesn't reproduce the outcome). */
export function buildExpressionRetryPrompt (failure: string): string {
    return `Your memory expressions failed their check: ${failure}\nReturn the same outcome with fixed expressions, or \`memory\` set to \`null\`.`
}
