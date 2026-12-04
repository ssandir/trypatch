import type { BuilderSource } from '../investigation/aiInvestigation/memory/memorySchema'

export function builderWithoutSteps (outcomeExpression: string): BuilderSource {
    return { steps: [], outcomeExpression }
}
