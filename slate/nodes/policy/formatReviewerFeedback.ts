export function formatReviewerFeedback(likelyIssue: string, probability: number, minConfidence: number): string {
    const trimmedIssue = likelyIssue.trim();
    if (trimmedIssue === '' || trimmedIssue.toLowerCase() === 'none') {
        return '';
    }
    if (!Number.isFinite(probability) || !Number.isFinite(minConfidence)) {
        return '';
    }
    if (probability < 0 || probability > 1 || minConfidence < 0 || minConfidence > 1) {
        return '';
    }
    if (probability < minConfidence) {
        return '';
    }
    return `Reviewer hint: likely_issue=${trimmedIssue} (p=${probability.toFixed(2)}).`;
}
