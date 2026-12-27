export function bestGridColumns(sizes: LayoutSize[], aspect: number, gapX: number, gapY: number): number {
    if (!Number.isFinite(aspect) || aspect <= 0) {
        aspect = 16 / 9;
    }
    if (sizes.length <= 1) {
        return 1;
    }

    let bestCols = 1;
    let bestScore = Infinity;

    for (let cols = 1; cols <= sizes.length; cols++) {
        const grid = layoutGrid(sizes, cols, gapX, gapY);
        const ratio = grid.width / Math.max(1, grid.height);
        const score = Math.abs(Math.log(ratio / aspect));

        if (score < bestScore - 1e-9) {
            bestScore = score;
            bestCols = cols;
        }
    }

    return bestCols;
}
