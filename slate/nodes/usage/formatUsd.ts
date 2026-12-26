export function formatUsd(cost: number): string {
    if (!Number.isFinite(cost) || cost <= 0) {
        return "$0.00";
    }
    if (cost < 0.01) {
        return "<$0.01";
    }
    return "$" + cost.toFixed(2);
}
