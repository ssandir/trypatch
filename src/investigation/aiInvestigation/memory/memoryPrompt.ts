import type { CelCallVariables } from '../cel'
import { formatForLLM } from '../prompt/formatForLLM'
import { TEST_CEL_EXPRESSION_TOOL_NAME } from '../tools/builtin'
import type { MemoryEntry } from './entries'
import type { BuiltOutcome } from './types'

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
    '- Available: `&&`, `||`, `!`, `?:`, `in`, `size()`, `contains()`, `startsWith()`, `endsWith()`, `lowerAscii()`, `split()`, `trim()`, `int()`, `double()`, `string()`, `parseJson()` (JSON text to data, numbers as doubles), and the macros `exists`, `all`, `map`, `filter`. There are no loops or assignments.',
    '- A builder writes the outcome as a map with quoted keys, e.g. `{"type": "result", "result": {"price": args[0].qty * 2.0}}`.',
].join('\n')

function formatCall (celVariables: CelCallVariables): string {
    return formatForLLM({ error: celVariables.error, args: celVariables.args })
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

/** Appended to the investigation prompt when a remembered entry matched this call but isn't trusted yet. */
export function buildConfirmationPrompt (entry: MemoryEntry, built: BuiltOutcome): string {
    return [
        'A remembered matcher accepted this call. Decide whether its builder\'s outcome is correct for it, instead of investigating from scratch.',
        `Matcher: ${entry.matcher.source}`,
        `Builder:\n${formatForLLM(entry.builder.source)}`,
        ...entry.builder.steps.length > 0 ? [`Step results for this call:\n${formatForLLM(built.stepResults)}`] : [],
        `Builder outcome for this call:\n${formatForLLM(built.outcome)}`,
        `First remembered call, for which the builder is correct:\n${formatCall(entry.firstCall)}`,
        ...entry.nonMatchingCalls.length > 0 ? [`Calls the matcher must not match, numbered:\n${entry.nonMatchingCalls.map((nonMatchingCall, index) => `${index + 1}. ${formatCall(nonMatchingCall)}`).join('\n')}`] : [],
        'Answer `confirm` if the builder outcome is correct. Otherwise answer `adjust`: a new matcher that rejects this call if it fails differently, a new builder that produces its correct outcome if it fails the same way, or both; set the one you keep to `null`.',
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
