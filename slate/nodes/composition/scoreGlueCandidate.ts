export function scoreGlueCandidate(usesCount: number, codeLines: number, isOrchestrator: boolean): number {
    if (usesCount < 2 || codeLines <= 0 || !Number.isFinite(usesCount) || !Number.isFinite(codeLines)) {
        return 0;
    }

    const base = Math.min(70, usesCount * 15) + Math.min(25, Math.round((usesCount / codeLines) * 100)) + (isOrchestrator ? 10 : 0);
    return Math.max(0, Math.min(100, Math.round(base)));
}
