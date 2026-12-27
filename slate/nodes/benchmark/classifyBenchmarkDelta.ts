export function classifyBenchmarkDelta(
    candidateOk: boolean,
    baselineOk: boolean,
    candidateTokens: number,
    baselineTokens: number,
    candidateFlows: number,
    baselineFlows: number
): 'pass' | 'improved' | 'regressed' {
    // Regressed conditions
    if (!candidateOk) return 'regressed';
    if (candidateFlows < baselineFlows) return 'regressed';
    if (baselineTokens > 0 && candidateTokens > baselineTokens * 1.25) return 'regressed';

    // Improved conditions
    if (candidateOk && (!baselineOk || candidateFlows > baselineFlows || (baselineTokens > 0 && candidateTokens <= baselineTokens * 0.9))) {
        return 'improved';
    }

    return 'pass';
}
