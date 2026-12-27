export function compareSemver(a: string, b: string): number {
    const parseVersion = (v: string): number[] => {
        const trimmed = v.replace(/^v/, '');
        const parts = trimmed.split('-')[0].split('.');
        const nums = parts.slice(0, 3).map(p => parseInt(p, 10) || 0);
        while (nums.length < 3) nums.push(0);
        return nums;
    };

    const aParts = parseVersion(a);
    const bParts = parseVersion(b);

    for (let i = 0; i < 3; i++) {
        if (aParts[i] < bParts[i]) return -1;
        if (aParts[i] > bParts[i]) return 1;
    }

    return 0;
}
