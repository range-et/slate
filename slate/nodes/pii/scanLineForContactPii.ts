export function scanLineForContactPii(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];

    const findings: PiiFinding[] = [];

    // Email matches
    const emailRegex = /(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}/g;
    for (const m of line.matchAll(emailRegex)) {
        const email = m[0];
        if (!isAllowlistedEmail(email)) {
            findings.push({
                rule: 'email',
                match: email,
                line: lineNumber,
                column: (m.index ?? 0) + 1
            });
        }
    }

    // Phone matches
    const phoneRegex = /\([2-9]\d{2}\)\s*[2-9]\d{2}-\d{4}|\+1-[2-9]\d{2}-[2-9]\d{2}-\d{4}/g;
    for (const m of line.matchAll(phoneRegex)) {
        const phone = m[0];
        const digits = phone.replace(/\D/g, '');
        if (!digits.slice(-7).startsWith('55501')) {
            findings.push({
                rule: 'phone',
                match: phone,
                line: lineNumber,
                column: (m.index ?? 0) + 1
            });
        }
    }

    return findings;
}
