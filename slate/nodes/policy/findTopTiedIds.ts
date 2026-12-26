export function findTopTiedIds(candidates: CandidateScore[], metricOrder: string[]): string[] {
    const passing = candidates.filter(c => c.gatesPassed);
    if (passing.length === 0) return [];

    const metricMap: Record<string, (c: CandidateScore) => number> = {
        mutation: c => c.mutationScore,
        complexity: c => c.complexity,
        loc: c => c.loc,
        tokens: c => c.tokens,
        latency: c => c.durationMs
    };

    const metrics = metricOrder.filter(m => m in metricMap);
    if (metrics.length === 0) return passing.map(c => c.id).sort();

    // Sort candidates by metricOrder (mutation higher wins, others lower wins)
    const sorted = [...passing].sort((a, b) => {
        for (const metric of metrics) {
            const cmp = metric === 'mutation' 
                ? metricMap[metric](b) - metricMap[metric](a) // higher wins
                : metricMap[metric](a) - metricMap[metric](b); // lower wins
            if (cmp !== 0) return cmp;
        }
        return 0;
    });

    // Find best values for each metric
    const bestValues: Record<string, number> = {};
    for (const metric of metrics) {
        bestValues[metric] = metricMap[metric](sorted[0]);
    }

    // Collect all candidates tied on all metrics
    const tied = sorted.filter(c => 
        metrics.every(metric => metricMap[metric](c) === bestValues[metric])
    );

    return tied.map(c => c.id).sort();
}
