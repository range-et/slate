export function shelfPack(sizes: LayoutSize[], maxRowWidth: number, gapX: number, gapY: number): GridResult {
    let x = 0;
    let y = 0;
    let shelfHeight = 0;
    let width = 0;
    let height = 0;
    const positions: { x: number; y: number }[] = [];

    for (const size of sizes) {
        if (x > 0 && x + size.width > maxRowWidth) {
            x = 0;
            y += shelfHeight + gapY;
            shelfHeight = 0;
        }

        positions.push({ x, y });
        width = Math.max(width, x + size.width);
        shelfHeight = Math.max(shelfHeight, size.height);
        x += size.width + gapX;
    }

    if (sizes.length > 0) {
        height = y + shelfHeight;
    }

    return { width, height, positions };
}
