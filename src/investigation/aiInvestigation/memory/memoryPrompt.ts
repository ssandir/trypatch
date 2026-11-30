import type { CelCallVariables } from '../cel'
import { formatForLLM } from '../prompt/formatForLLM'
import { TEST_CEL_EXPRESSION_TOOL_NAME } from '../tools/builtin'
import type { ConfirmationPromptInput } from './types'

const CEL_GUIDE = [
    'Memory expressions are CEL (cel.dev) over these variables:',
    '- `error`: the thrown error as data: `name`, `message`, its own properties such as `status` or `code`, and `cause`; no `stack`.',
    '- `args`: the call\'s arguments as shown above, so `args[0]` is the first one.',
    '- `methodName`, `methodMetadata` (`className`, `static`, `private`) and `timing` (`startedAt` timestamp, `durationMs`).',
    'Class instances, Maps and errors become maps of their own data properties; getters and methods are left out. Unreadable or circular values are `null`.',
    'Rules:',
    '- Numbers from the call are doubles: write `args[0].qty * 2.0`, not `* 2`. Comparisons such as `error.status == 429` work either way.',
    '- Check that a field exists with `"code" in error`; `has()` only works on a bound name, e.g. `cel.bind(order, args[0], has(order.coupon))`. Reading a missing field fails.',
    '- `matches()` takes JavaScript regular expression syntax without flags: write `[Tt]imeout`, not `(?i)timeout`.',
    '- Available: `&&`, `||`, `!`, `?:`, `in`, `size()`, `contains()`, `startsWith()`, `endsWith()`, `lowerAscii()`, `split()`, `trim()`, `int()`, `double()`, `string()`, and the macros `exists`, `all`, `map`, `filter`. There are no loops or assignments.',
    '- A builder writes the outcome as a map with quoted keys, e.g. `{"type": "result", "result": {"price": args[0].qty * 2.0}}`.',
].join('\n')

function formatCall (callVariables: CelCallVariables): string {
    return formatForLLM({ error: callVariables.error, args: callVariables.args })
}

/** Appended to the investigation prompt when memory is on, asking for a matcher and builder next to the outcome. */
export function buildLearningInstructions (): string {
    return [
        'Other calls may fail the same way. Besides the outcome, write `memory`: a matcher that is true for calls failing the same way as this one, and a builder that produces the right outcome (without `explanation`) for any call the matcher accepts.',
        'Matching calls then get the builder\'s outcome without an investigation, so make the matcher as narrow as the cause: match on what identifies the failure, and compute values that vary between calls in the builder.',
        'Set `memory` to `null` when later calls should not reuse this outcome, e.g. it depends on the time, on external state you looked up, or on chance.',
        `Check both expressions with the ${TEST_CEL_EXPRESSION_TOOL_NAME} tool before answering.`,
        CEL_GUIDE,
    ].join('\n\n')
}

/** Appended to the investigation prompt when a remembered matcher accepted this call but isn't trusted yet. */
export function buildConfirmationPrompt (input: ConfirmationPromptInput): string {
    return [
        'A remembered matcher accepted this call. Decide whether its builder\'s outcome is correct for it, instead of investigating from scratch.',
        `Matcher: ${input.matcher}`,
        ...input.exclusions.length > 0 ? [`Exclusions, each true for a call the memory must not match:\n${input.exclusions.join('\n')}`] : [],
        `Builder: ${input.builder}`,
        `Builder outcome for this call:\n${formatForLLM(input.builtOutcome)}`,
        `First remembered call, for which the builder is correct:\n${formatCall(input.firstCall)}`,
        ...input.excludedCalls.length > 0 ? [`Calls excluded so far:\n${input.excludedCalls.map(formatCall).join('\n')}`] : [],
        'Answer `confirm` if the builder outcome is correct, `adjustBuilder` with a new builder if this call fails the same way but needs a different outcome, or `exclude` with an exclusion if it fails differently.',
        CEL_GUIDE,
    ].join('\n\n')
}

/** The turn after an `exclude` verdict: this call still needs its own outcome, and a memory for errors like it. */
export function buildRelearnPrompt (): string {
    return 'The exclusion is saved. Now investigate this call as a new failure: return its outcome and a `memory` for calls failing the same way as this one, as described above.'
}

/** The one retry turn after a learned expression fails its check (it doesn't compile, or doesn't reproduce the outcome). */
export function buildExpressionRetryPrompt (failure: string): string {
    return `Your memory expressions failed their check: ${failure}\nReturn the same outcome with fixed expressions, or \`memory\` set to \`null\`.`
}
