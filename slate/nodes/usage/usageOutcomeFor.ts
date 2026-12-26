export function usageOutcomeFor(cancelled: boolean, finishReason: string | null, succeeded: boolean): 'ok' | 'truncated' | 'error' | 'cancelled' {
    if (cancelled) {
        return 'cancelled';
    }
    if (finishReason === 'length') {
        return 'truncated';
    }
    if (succeeded) {
        return 'ok';
    }
    return 'error';
}
