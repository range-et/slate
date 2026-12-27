export function classifyGlueSeverity(score: number, usesCount: number): 'none' | 'consider' | 'strong' {
    if (usesCount >= 3 && score >= 60) {
        return 'strong';
    }
    if (usesCount >= 2 && score >= 30) {
        return 'consider';
    }
    return 'none';
}
