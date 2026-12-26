export function computeGrasshopperRatio(flowsWired: number, totalAtoms: number): number {
    if (!Number.isFinite(flowsWired) || !Number.isFinite(totalAtoms) || flowsWired < 0 || totalAtoms <= 0) {
        return 0;
    }
    const ratio = flowsWired / totalAtoms;
    return Math.round(ratio * 1000) / 1000;
}
