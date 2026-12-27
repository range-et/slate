export function nextWorkerCooldownMs(kind: 'rate_limit' | 'timeout' | 'transport', consecutiveFailures: number, baseMs: number, maxMs: number): number {
    const failures = Math.max(1, Number.isFinite(consecutiveFailures) ? Math.trunc(consecutiveFailures) : 1);
    const safeBase = Number.isFinite(baseMs) && baseMs > 0 ? baseMs : 0;
    const safeMax = Number.isFinite(maxMs) && maxMs > 0 ? maxMs : 0;
    
    let multiplier = 1.0;
    if (kind === 'rate_limit') multiplier = 2.0;
    else if (kind === 'timeout') multiplier = 1.5;
    else if (kind === 'transport') multiplier = 1.0;
    
    const exponent = Math.min(failures - 1, 6);
    const raw = Math.round(safeBase * multiplier * (2 ** exponent));
    
    return Math.min(safeMax, Math.max(0, raw));
}
