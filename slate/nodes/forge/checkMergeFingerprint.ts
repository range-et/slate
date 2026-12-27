export function checkMergeFingerprint(expectedHash: string, currentHash: string | null): 'ok' | 'conflict' | 'missing' {
    if (currentHash === null || currentHash.trim() === '') {
        return 'missing';
    }
    if (currentHash === expectedHash) {
        return 'ok';
    }
    return 'conflict';
}
