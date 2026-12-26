export function classFrameColumns(methodCount: number): number {
    if (methodCount <= 3) {
        return 1;
    } else if (methodCount <= 8) {
        return 2;
    } else {
        return 3;
    }
}
