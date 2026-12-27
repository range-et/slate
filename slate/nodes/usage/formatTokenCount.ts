export function formatTokenCount(tokens: number): string {
    if (!Number.isFinite(tokens) || tokens < 0) {
        return '0';
    }

    const n = Math.round(tokens);

    if (n < 1000) {
        return String(n);
    }

    if (n < 10_000) {
        const val = (n / 1000).toFixed(1);
        return val.endsWith('.0') ? val.slice(0, -2) + 'k' : val + 'k';
    }

    if (n < 1_000_000) {
        return Math.round(n / 1000) + 'k';
    }

    if (n < 10_000_000) {
        const val = (n / 1_000_000).toFixed(1);
        return val.endsWith('.0') ? val.slice(0, -2) + 'M' : val + 'M';
    }

    return Math.round(n / 1_000_000) + 'M';
}
