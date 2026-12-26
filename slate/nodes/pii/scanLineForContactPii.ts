export function scanLineForContactPii(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];

    const findings: PiiFinding[] = [];
    const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
    const phoneRegex = /\(\d{3}\)\s*\d{3}-\d{4}|\+1-\d{3}-\d{3}-\d{4}/g;

    for (const m of line.matchAll(emailRegex)) {
        if (!isAllowlistedEmail(m[0])) {
            findings.push({
                rule: 'email',
                match: m[0],
                line: lineNumber,
                column: (m.index ?? 0) + 1
            });
        }
    }

    for (const m of line.matchAll(phoneRegex)) {
        const digits = m[0].replace(/\D/g, '');
        if (!digits.slice(-7).startsWith('55501')) {
            findings.push({
                rule: 'phone',
                match: m[0],
                line: lineNumber,
                column: (m.index ?? 0) + 1
            });
        }
    }

    return findings;
}
