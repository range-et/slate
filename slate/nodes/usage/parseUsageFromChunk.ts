export function parseUsageFromChunk(payload: unknown): StreamUsageCounts | null {
    if (typeof payload !== 'object' || payload === null) return null;
    const usage = (payload as { usage?: unknown }).usage;
    if (typeof usage !== 'object' || usage === null) return null;

    const u = usage as { 
        prompt_tokens?: unknown; 
        completion_tokens?: unknown; 
        prompt_tokens_details?: unknown; 
        cost?: unknown 
    };

    const result: Partial<StreamUsageCounts> = {};

    const validCount = (v: unknown): number | null => 
        typeof v === 'number' && isFinite(v) && v >= 0 ? Math.round(v) : null;

    const validCost = (v: unknown): number | null => 
        typeof v === 'number' && isFinite(v) && v >= 0 ? v : null;

    const pt = validCount(u.prompt_tokens);
    if (pt !== null) result.promptTokens = pt;

    const ct = validCount(u.completion_tokens);
    if (ct !== null) result.completionTokens = ct;

    if (typeof u.prompt_tokens_details === 'object' && u.prompt_tokens_details !== null) {
        const details = u.prompt_tokens_details as { cached_tokens?: unknown };
        const cached = validCount(details.cached_tokens);
        if (cached !== null) result.cachedTokens = cached;
    }

    const cost = validCost(u.cost);
    if (cost !== null) result.cost = cost;

    return Object.keys(result).length > 0 ? result as StreamUsageCounts : null;
}
