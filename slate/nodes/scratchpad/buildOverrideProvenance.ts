export function buildOverrideProvenance(reason: string, timestampMs: number): { author: string; reason: string; timestampMs: number } {
    const trimmedReason = reason.trim();
    const reasonValue = trimmedReason.length > 0 ? trimmedReason : 'direct override';
    const timestampValue = typeof timestampMs === 'number' && isFinite(timestampMs) && timestampMs >= 0 
        ? Math.floor(timestampMs) 
        : 0;
    
    return {
        author: 'scratchpad-override',
        reason: reasonValue,
        timestampMs: timestampValue
    };
}
