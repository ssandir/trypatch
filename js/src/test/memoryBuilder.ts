import type { BuilderSource } from '../investigation/aiInvestigation/outcomeBuilder'

export function builderWithoutSteps (outcomeExpression: string): BuilderSource {
    return { steps: [], outcomeExpression }
}
