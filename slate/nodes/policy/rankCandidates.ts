export function rankCandidates(candidates: CandidateScore[], metricOrder: string[]): string[] {
    const filtered = candidates.filter(c => c.gatesPassed);
    
    const compare = (a: CandidateScore, b: CandidateScore): number => {
        for (const metric of metricOrder) {
            let diff = 0;
            if (metric === 'mutation') {
                diff = b.mutationScore - a.mutationScore;
            } else if (metric === 'complexity') {
                diff = a.complexity - b.complexity;
            } else if (metric === 'loc') {
                diff = a.loc - b.loc;
            } else if (metric === 'tokens') {
                diff = a.tokens - b.tokens;
            } else if (metric === 'latency') {
                diff = a.durationMs - b.durationMs;
            }
            if (diff !== 0) return diff;
        }
        return a.id.localeCompare(b.id);
    };
    
    filtered.sort(compare);
    return filtered.map(c => c.id);
}
