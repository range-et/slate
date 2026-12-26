export function shouldFlagWeakCases(casesSufficient: boolean, probability: number, minConfidence: number): boolean {
    if (!Number.isFinite(probability) || !Number.isFinite(minConfidence)) {
        return false;
    }
    if (probability < 0 || probability > 1 || minConfidence < 0 || minConfidence > 1) {
        return false;
    }
    return !casesSufficient && probability >= minConfidence;
}
