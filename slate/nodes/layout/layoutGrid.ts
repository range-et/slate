export function layoutGrid(sizes: LayoutSize[], columns: number, gapX: number, gapY: number): GridResult {
    if (sizes.length === 0) {
        return { positions: [], width: 0, height: 0 };
    }

    const cols = Math.max(1, Math.min(Math.trunc(columns) || 1, sizes.length));
    const rows = Math.ceil(sizes.length / cols);

    const colWidths = new Array(cols).fill(0);
    const rowHeights = new Array(rows).fill(0);

    for (let i = 0; i < sizes.length; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        colWidths[col] = Math.max(colWidths[col], sizes[i].width);
        rowHeights[row] = Math.max(rowHeights[row], sizes[i].height);
    }

    const positions: { x: number; y: number }[] = [];
    let width = 0;
    let height = 0;

    for (let i = 0; i < sizes.length; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);

        let x = 0;
        for (let c = 0; c < col; c++) {
            x += colWidths[c] + gapX;
        }

        let y = 0;
        for (let r = 0; r < row; r++) {
            y += rowHeights[r] + gapY;
        }

        positions.push({ x, y });

        if (col === cols - 1) {
            width = x + colWidths[col];
        }
        if (row === rows - 1) {
            height = y + rowHeights[row];
        }
    }

    if (sizes.length > 0 && cols > 0) {
        width = colWidths.reduce((sum, w, i) => sum + w + (i < cols - 1 ? gapX : 0), 0);
        height = rowHeights.reduce((sum, h, i) => sum + h + (i < rows - 1 ? gapY : 0), 0);
    }

    return { positions, width, height };
}
