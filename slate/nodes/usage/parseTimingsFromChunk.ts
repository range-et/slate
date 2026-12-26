export function parseTimingsFromChunk(payload: unknown): StreamUsageCounts | null {
    if (typeof payload !== 'object' || payload === null) return null;
    
    const timings = (payload as { timings?: unknown }).timings;
    if (typeof timings !== 'object' || timings === null) return null;
    
    const promptN = (timings as { prompt_n?: unknown }).prompt_n;
    const predictedN = (timings as { predicted_n?: unknown }).predicted_n;
    
    const promptTokens = typeof promptN === 'number' && Number.isFinite(promptN) && promptN >= 0 
        ? Math.round(promptN) 
        : undefined;
        
    const completionTokens = typeof predictedN === 'number' && Number.isFinite(predictedN) && predictedN >= 0 
        ? Math.round(predictedN) 
        : undefined;
    
    if (promptTokens === undefined && completionTokens === undefined) return null;
    
    const result: StreamUsageCounts = {};
    if (promptTokens !== undefined) result.promptTokens = promptTokens;
    if (completionTokens !== undefined) result.completionTokens = completionTokens;
    
    return result;
}
