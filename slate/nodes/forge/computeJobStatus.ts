export function computeJobStatus(nodeStates: string[]): 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled' {
    if (nodeStates.length === 0) return 'completed';
    
    const states = new Set(nodeStates);
    
    if (states.has('forging') || states.has('verifying')) return 'running';
    if (states.size === 1 && states.has('queued')) return 'queued';
    if (states.has('queued')) return 'running';
    if (states.size === 1 && states.has('cancelled')) return 'cancelled';
    
    const mergedPassedSkipped = new Set(['merged', 'passed', 'skipped']);
    const allMergedPassedSkipped = [...states].every(s => mergedPassedSkipped.has(s));
    if (allMergedPassedSkipped) return 'completed';
    
    const hasMergedOrPassed = states.has('merged') || states.has('passed');
    if (hasMergedOrPassed) return 'partial';
    
    if (states.has('cancelled')) return 'cancelled';
    
    return 'failed';
}
